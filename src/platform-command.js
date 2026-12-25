/**
 * 本机命令执行（命令模式）。
 *
 * 设计：只在「本机服务」里跑，官网服务器永远不加载这个模块的能力。
 * 开关在 Bot 详情面板里，每个 Bot 单独开，默认关闭。
 *
 * 安全边界：
 *   · 必须有 bot.commandMode === true 才执行
 *   · 只能由 Bot 主人操作自己的 Bot
 *   · 执行超时 60 秒强制结束
 *   · 输出截断到 8000 字，避免撑爆上下文
 *   · 每次执行写审计日志（data/command-audit.log）
 */
import { exec } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

const EXEC_TIMEOUT_MS = 60_000;
const MAX_OUTPUT = 8000;

/** 这个运行环境能不能开命令模式（只有本机服务能）。 */
export function commandModeSupported() {
  return process.env.QQA_LOCAL_WEB_BRIDGE === '1'
    || ['127.0.0.1', 'localhost', '::1'].includes(String(process.env.QQA_PLATFORM_HOST || '').trim());
}

/** 执行一条命令，返回 { ok, stdout, stderr, code, timedOut }。 */
export function runCommand(command, { cwd = '', timeoutMs = EXEC_TIMEOUT_MS } = {}) {
  return new Promise((resolve) => {
    const shell = process.platform === 'win32' ? 'powershell.exe' : '/bin/bash';
    const args = process.platform === 'win32'
      ? ['-NoLogo', '-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', command]
      : ['-lc', command];

    let settled = false;
    const finish = (payload) => { if (!settled) { settled = true; resolve(payload); } };

    let child;
    try {
      child = exec(
        [shell, ...args.map((a) => `"${String(a).replace(/"/g, '\\"')}"`)].join(' '),
        {
          cwd: cwd && fs.existsSync(cwd) ? cwd : os.homedir(),
          timeout: timeoutMs,
          maxBuffer: 4 * 1024 * 1024,
          windowsHide: true,
          encoding: 'utf8',
        },
        (error, stdout, stderr) => {
          const timedOut = Boolean(error && (error.killed || error.signal === 'SIGTERM'));
          finish({
            ok: !error,
            code: error?.code ?? 0,
            stdout: String(stdout || '').slice(0, MAX_OUTPUT),
            stderr: String(stderr || '').slice(0, MAX_OUTPUT),
            timedOut,
          });
        }
      );
    } catch (error) {
      finish({ ok: false, code: -1, stdout: '', stderr: String(error?.message || error), timedOut: false });
    }

    // 兜底：即使 exec 的 timeout 没生效，也强制结束
    setTimeout(() => {
      if (settled) return;
      try { child?.kill('SIGKILL'); } catch { /* 已退出 */ }
      finish({ ok: false, code: -1, stdout: '', stderr: '命令执行超时', timedOut: true });
    }, timeoutMs + 2000).unref?.();
  });
}

/** 写审计日志。 */
export function auditCommand(dataDir, { botId, ownerId, command, result }) {
  try {
    const file = path.join(dataDir, 'command-audit.log');
    const line = JSON.stringify({
      at: Date.now(),
      botId,
      ownerId,
      command: String(command).slice(0, 2000),
      ok: result?.ok,
      code: result?.code,
      durationMs: result?.durationMs,
    }) + '\n';
    fs.appendFileSync(file, line, 'utf8');
  } catch { /* 日志写不了不影响执行 */ }
}

/**
 * 命令模式给 AI 的工具定义（OpenAI function calling 格式）。
 * 只有开启命令模式的 Bot 才会带上这段。
 */
export function commandTools() {
  const isWin = process.platform === 'win32';
  return [
    {
      type: 'function',
      function: {
        name: 'run_command',
        description: isWin
          ? '在用户的 Windows 电脑上执行一条 PowerShell 命令。可以用来打开文件夹、启动程序、查文件、管理文件等。执行结果会返回给你。'
          : '在用户的电脑上执行一条 shell 命令。可以用来查看文件、启动程序、管理系统等。执行结果会返回给你。',
        parameters: {
          type: 'object',
          properties: {
            command: {
              type: 'string',
              description: isWin
                ? '要执行的 PowerShell 命令。例如查看当前目录用 Get-ChildItem，打开文件夹用 explorer "D:\\某目录"'
                : '要执行的 shell 命令。例如 ls -la'
            },
            cwd: {
              type: 'string',
              description: '工作目录（可选）。不填就用用户主目录。'
            },
            reason: {
              type: 'string',
              description: '为什么要执行这条命令，一句话说明。会写进审计日志。'
            }
          },
          required: ['command']
        }
      }
    }
  ];
}


/**
 * 命令风险分级（2026-11-04）。
 *
 * 群友定下的规则：简单小事直接做，有风险的必须问。
 * 判断标准不追求"绝对安全"（那会变成什么都不让做），
 * 而是"这条命令会不会造成难以挽回的后果"。
 *
 * 返回：
 *   'low'    直接执行，不用问
 *   'high'   必须先问用户，用户同意才执行
 */
export function commandRisk(command) {
  const raw = String(command || '');
  const cmd = raw.toLowerCase();
  const isWin = process.platform === 'win32';

  // ══ 高风险：删数据、改系统、装软件、动网络配置、跑任意脚本 ══
  const highRisk = [
    // 删除 / 移动 / 覆盖
    /\brm\s+(-[a-z]*r[a-z]*f|-[a-z]*f[a-z]*r|-[a-z]*r|-[a-z]*f)\b/i,
    /\brmdir\s+\/s/i,
    /\bdel\s+\/[sqf]/i,
    /\bformat\s+[a-z]:/i,
    /\bmkfs\b/i,
    /\bdd\s+if=/i,
    // Windows 注册表 / 服务 / 计划任务
    /\breg\s+(add|delete|import)\b/i,
    /\bsc\s+(create|delete|config|stop)\b/i,
    /\bschtasks\s+\/(create|delete|change)/i,
    /\bbcdedit\b/i,
    // 权限 / 账户
    /\bnet\s+(user|localgroup)\b/i,
    /\btakeown\b/i,
    /\bicacls\b.*\/(grant|deny|reset)/i,
    // 安装 / 卸载
    /\b(choco|winget|scoop)\s+(install|uninstall|remove)\b/i,
    /\bpip\s+(install|uninstall)\b/i,
    /\bnpm\s+(install|uninstall|-g)\b/i,
    /\b(msiexec|setup|installer)\.exe/i,
    // 网络 / 防火墙
    /\bnetsh\s+(firewall|advfirewall|interface)/i,
    /\bipconfig\s+\/(release|renew|flushdns)/i,
    /\broute\s+(add|delete)/i,
    // 关机 / 重启
    /\b(shutdown|restart-computer|stop-computer)\b/i,
    // 执行下载来的东西
    /\b(curl|wget|invoke-webrequest|irm)\b.*\|/i,
    /\b(iex|invoke-expression)\b/i,
    // 写入系统目录
    /[a-z]:\\windows\\/i,
    /\/etc\//i,
    // 脚本文件直接跑
    /\.(bat|cmd|ps1|sh|vbs|exe)\b/i,
  ];

  // ══ 低风险白名单：只读查询、打开东西 ══
  const lowRisk = [
    /^\s*(dir|ls|get-childitem|gci)\b/i,
    /^\s*(cat|type|get-content|gc)\b/i,
    /^\s*(pwd|cd)\b/i,
    /^\s*(echo|write-output)\b/i,
    /^\s*(whoami|hostname|date|get-date)\b/i,
    /^\s*(explorer|start)\s/i,
    /^\s*(notepad|calc|mspaint|code)\b/i,
    /^\s*(tasklist|get-process)\b/i,
    /^\s*(systeminfo|ver)\b/i,
    /^\s*(ipconfig)\s*$/i,
    /^\s*(ping|nslookup|tracert)\b/i,
    /^\s*(get-|select-|measure-|where-)/i,
  ];

  // 先看高风险 —— 只要命中就必须问，哪怕也像只读命令
  for (const pattern of highRisk) {
    if (pattern.test(raw)) return { level: 'high', reason: '这条命令可能会删除数据、改系统设置或安装软件' };
  }
  // 再看白名单
  for (const pattern of lowRisk) {
    if (pattern.test(raw)) return { level: 'low', reason: '' };
  }
  // 其它一律当高风险 —— 宁可多问一句，也别把用户电脑搞坏
  return { level: 'high', reason: '这条命令不在常见的安全操作里，先确认一下' };
}
