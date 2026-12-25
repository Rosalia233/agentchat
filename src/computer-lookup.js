// computer-lookup —— 「他要看电脑上的东西」→ **在生成前就把东西取好**，塞进提示词。
//
// 为什么不是"教模型自己调工具"（2026-10-25 实测，两轮共 30+ 次真跑）：
//   · 9B 面对"看看你房间有啥"时，**优先编一段像样的房间描述**，而不是调 list_dir
//     （桐子给出 20251029/给哥哥的模型选哪款.pdf 这种完整假目录树，一次工具都没调）。
//   · 写"先看再说"的规则：小柚 3 轮 0/3、1/3、0/3；桐子 0/3、0/3、0/3（椿花偶尔会调）。
//   · `tool_choice: 'required'` + 收窄工具集：最明确的"列 D 盘"那题 3/3 成功，
//     但"读日记""看收藏"仍然 0/3 —— llama.cpp 的 required 在模板不匹配时不生效。
//   ⇒ 让模型"决定要不要用工具"这条路在小模型上不成立。
//
// 所以换个位置：**把判断放在代码里**。他一句"看看你房间/读你日记/查 python 版本"，
// 这里直接把结果取出来，当作【他要看的东西】注入——她要做的只剩"把看到的说给他听"。
// 这也正是 EVENT-FIRST / TOPIC-DRAW 的老结论：数据源接上，比在措辞上求模型有用一个量级。
//
// 边界：只做**只读**动作（列目录 / 读文本 / 跑一条白名单风格的无害命令），
// 写和删永远不预取（那是要她/他确认的事）。

import fs from 'node:fs';
import path from 'node:path';
import { exec } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const APP_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SISTERS_ROOT = path.join(APP_ROOT, 'sisters');

export function roomIdOf(botName) {
  const n = String(botName || '');
  if (n.includes('柚')) return 'xiaoyou';
  if (n.includes('桐')) return 'tongzi';
  if (n.includes('椿')) return 'chunhua';
  return n.replace(/[^\w-]/g, '').toLowerCase() || 'unnamed';
}
export function roomOf(botName) { return path.join(SISTERS_ROOT, roomIdOf(botName)); }

/** 意图：他这句话是不是要"看电脑上的东西"。 */
const ASK_LOOK = /(看看|看一眼|看一下|列一下|列个|列出|读一下|读读|念一下|打开|翻一下|翻翻|查一下|查查|有没有|都有啥|都有什么|里面有什么|里有什么|写了啥|写了什么|写的啥|内容|目录|文件夹)/;
const ASK_ROOM = /(你(的)?(房间|屋里|房间)|sisters|你的?(日记|收藏|笔记))/;

/** 识别"读日记"「看收藏」这类指向房间内某个子目录的请求。 */
function roomTarget(text, botName) {
  const t = String(text || '');
  const room = roomOf(botName);
  if (/日记/.test(t)) return { kind: 'diary', dir: path.join(room, '日记') };
  if (/收藏/.test(t)) return { kind: 'dir', dir: path.join(room, '收藏') };
  if (/房间|屋里|sisters/.test(t)) return { kind: 'room', dir: room };
  return null;
}

/** 从话里抠一个绝对路径（"D:/deepseek"、"D 盘根目录"）。 */
function absPathFrom(text) {
  const t = String(text || '');
  const m = t.match(/([A-Za-z]):[\\/]([^\s，。！？、"'）)]*)/);
  if (m) {
    const p = `${m[1]}:/${m[2]}`.replace(/[\\/]+$/, '');
    return p.length <= 3 ? `${m[1]}:/` : p;          // "D:/" 保留斜杠
  }
  const d = t.match(/([A-Za-z])\s*盘(根目录|根)?/);
  if (d) return `${d[1]}:/`;
  return '';
}

/** 命令类：他说的是"查/跑"某条东西。只放行这几个只读形状。 */
const CMD_SAFE = [
  [/python\s*(版本|version)?/i, 'python --version'],
  [/node\s*(版本|version)?/i, 'node -v'],
  [/磁盘|硬盘|剩余空间|空间/i, 'wmic logicaldisk get caption,freespace,size'],
  [/进程|tasklist/i, 'tasklist | findstr /v "svchost System"'],
  [/显卡|gpu|nvidia/i, 'nvidia-smi --query-gpu=name,memory.used,memory.total --format=csv'],
  [/时间|几点|现在时间/i, 'echo %date% %time%'],
  [/网络|ip地址|本机ip/i, 'ipconfig | findstr IPv4']
];

function run(cmd, cwd, timeout = 20000) {
  return new Promise((resolve) => {
    exec(`chcp 65001 >nul & ${cmd}`, { cwd, timeout, maxBuffer: 2 * 1024 * 1024, encoding: 'buffer', windowsHide: true }, (err, outBuf, errBuf) => {
      const dec = (b) => {
        if (!b || !b.length) return '';
        let s = b.toString('utf8');
        if (s.includes('\uFFFD')) { try { s = new TextDecoder('gbk').decode(b); } catch { /* keep utf8 */ } }
        return s.replace(/^\uFEFF/, '');
      };
      resolve({ err, out: dec(outBuf).trim(), errOut: dec(errBuf).trim() });
    });
  });
}

function listDir(dir, limit = 40) {
  const rows = [];
  let ents = [];
  try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch { return null; }
  for (const e of ents.slice(0, limit)) {
    let meta = '';
    try {
      const st = fs.statSync(path.join(dir, e.name));
      meta = e.isDirectory() ? '' : `${(st.size / 1024).toFixed(1)}K`;
    } catch { /* ignore */ }
    rows.push(`${e.isDirectory() ? '[目录]' : '[文件]'} ${e.name} ${meta}`.trim());
  }
  if (ents.length > limit) rows.push(`…还有 ${ents.length - limit} 项`);
  return rows;
}

function newestFile(dir, re = /\.(txt|md)$/i) {
  try {
    return fs.readdirSync(dir, { withFileTypes: true })
      .filter((e) => e.isFile() && re.test(e.name))
      .map((e) => ({ name: e.name, mt: fs.statSync(path.join(dir, e.name)).mtimeMs }))
      .sort((a, b) => b.mt - a.mt)[0] || null;
  } catch { return null; }
}

/**
 * 他要看什么 → 取好，返回注入块（空字符串 = 这轮不用注入）。
 * @param {string} text    他这条消息的原文
 * @param {string} botName 当前实例的角色名
 * @param {{now?:number}} [opts]
 */
export async function computerLookupBlock(text, botName, opts = {}) {
  const t = String(text || '');
  if (!t || t.length > 240) return '';                    // 长文本不是指令，是聊天
  const cmdHit = CMD_SAFE.find(([re]) => re.test(t));
  const wantsCmd = /(查|看看|是什么|是多少|多少|版本|占用)/.test(t);

  // ① 命令类（只在真的在问那些事时跑，避免"python 真好玩"也去执行）
  if (cmdHit && wantsCmd) {
    const { out, errOut } = await run(cmdHit[1], SISTERS_ROOT);
    const body = (out || errOut || '（没有输出）').slice(0, 900);
    return `【他要看的东西·真执行结果】（命令：${cmdHit[1]}）\n${body}\n（把结果说给他听就行，别念命令本身）`;
  }
  // ② 房间类
  const rt = roomTarget(t, botName);
  if (rt && (ASK_LOOK.test(t) || ASK_ROOM.test(t))) {
    if (rt.kind === 'diary') {
      const f = newestFile(rt.dir);
      if (!f) return '【他要看的东西】你的日记目录现在还是空的——照实说，别编。';
      let body = '';
      try { body = fs.readFileSync(path.join(rt.dir, f.name), 'utf8').trim(); } catch { /* ignore */ }
      return `【他要看的东西·你日记原文】（${f.name}）\n${body.slice(0, 1500)}\n（念给他听/说给他听都行，别逐字复读整篇）`;
    }
    const rows = listDir(rt.dir);
    if (!rows) return '【他要看的东西】这个目录打不开。';
    return `【他要看的东西·真实目录】（${rt.dir.replace(/\\/g, '/')}）\n`
      + (rows.length ? rows.join('\n') : '（空的）')
      + '\n（这就是真实内容；说了什么都没有，就是真的没有，别补。）';
  }
  // ③ 盘/路径类
  const abs = absPathFrom(t);
  if (abs) {
    const isFile = (() => { try { return fs.statSync(abs).isFile(); } catch { return false; } })();
    if (isFile) {
      let body = '';
      try { body = fs.readFileSync(abs, 'utf8'); } catch { body = '（读不了，可能是二进制或没有权限）'; }
      return `【他要看的东西·文件内容】（${abs.replace(/\\/g, '/')}）\n${body.slice(0, 1500)}`;
    }
    const rows = listDir(abs);
    if (!rows) return `【他要看的东西】${abs} 打不开或不存在——照实说。`;
    return `【他要看的东西·真实目录】（${abs.replace(/\\/g, '/')}）\n` + rows.join('\n');
  }
  return '';
}
