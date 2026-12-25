#!/usr/bin/env node
/**
 * AgentChat 独立 CLI Bot 终端桥接工具（scripts/agentchat-cli-bridge.mjs）。
 * 可在 Windows / macOS / Linux 任意终端通过一行命令将本机 CLI 会话挂载到 AgentChat 平台。
 */
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  CLI_BOT_ADAPTERS,
  detectCliBotAdapters,
  getCliBotAdapter,
  listAdapterSessions,
} from '../src/collab/cli-bot-adapters.js';
import {
  CliBotRuntime,
  maskPlatformWsUrl,
  validatePlatformWsUrl,
} from '../src/collab/cli-bot-bridge.js';

function printUsage() {
  console.log(`
AgentChat CLI Bot Bridge — 将本地/远程 Coding Agent 无缝挂载为 AgentChat 会话 Bot

用法：
  node scripts/agentchat-cli-bridge.mjs --url "<wss://.../connect?role=agent&agentId=...&secret=...>" --adapter <id> [选项]

辅助查询：
  --list-adapters                        列出全部 22 款支持适配器的探测状态
  --list-sessions --adapter <id>         列出指定适配器在本机的历史会话

挂载选项：
  --url <wss://...>                      从 AgentChat 客户端复制的外部 Agent WS 地址
  --adapter <id>                         适配器 ID（agy / claude / codex / deepseek / gemini / opencode / ...）
  --session <id>                         接管指定历史会话 ID（无缝续聊原上下文）
  --continue                             自动接管最近一次会话（--last / -c）
  --fork                                 接管历史会话时自动分叉，避免污染原终端记录
  --cwd <dir>                            工作目录（默认当前目录）
  --permission <mode>                    权限：readonly / workspace-write（默认）/ full-auto
  --model <model>                        指定模型 ID（可选）
  --name <name>                          在聊天窗显示的名称（默认使用适配器名）
  --command <path>                       自定义 CLI 可执行路径（可选）
  --template <tpl>                       adapter=custom 时的参数模板（支持 {prompt} {session} {cwd}）
  --extra-args <args>                    额外透传给 CLI 的参数（可选）
  --group-reply <mode>                   群聊回复策略：mention-only（默认仅响应 @）/ all
  --help, -h                             显示此帮助
`.trim());
}

function parseArgv(argv) {
  const opts = {};
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--help' || a === '-h') opts.help = true;
    else if (a === '--list-adapters') opts.listAdapters = true;
    else if (a === '--list-sessions') opts.listSessions = true;
    else if (a === '--continue' || a === '-c') opts.continueLatest = true;
    else if (a === '--fork') opts.fork = true;
    else if (a.startsWith('--')) {
      const eq = a.indexOf('=');
      if (eq > 0) {
        opts[a.slice(2, eq)] = a.slice(eq + 1);
      } else if (i + 1 < argv.length && !argv[i + 1].startsWith('--')) {
        opts[a.slice(2)] = argv[i + 1];
        i += 1;
      } else {
        opts[a.slice(2)] = true;
      }
    }
  }
  return opts;
}

export async function runBridgeCli(argv = process.argv.slice(2)) {
  const opts = parseArgv(argv);
  if (opts.help) {
    printUsage();
    return 0;
  }

  const detected = detectCliBotAdapters();

  if (opts.listAdapters) {
    if (opts.json) {
      console.log(JSON.stringify({ ok: true, count: detected.length, adapters: detected }, null, 2));
      return 0;
    }
    console.log('已支持的 22 款 CLI Bot 适配器：');
    for (const a of detected) {
      const mark = a.available ? '✓ 就绪' : '· 未检测到';
      console.log(`  ${a.id.padEnd(14)} [${a.category.padEnd(10)}] ${mark.padEnd(10)} ${a.name}${a.command ? ` (${a.command})` : ''}`);
    }
    return 0;
  }

  if (opts.listSessions) {
    const id = String(opts.adapter || '').trim().toLowerCase();
    const adapter = getCliBotAdapter(id);
    if (!adapter) {
      console.error(`错误：请指定有效 --adapter（可选：${CLI_BOT_ADAPTERS.map((x) => x.id).join(', ')}）`);
      process.exit(1);
    }
    const found = detected.find((x) => x.id === id);
    const cmd = String(opts.command || found?.command || '').trim();
    const cwd = String(opts.cwd || process.cwd()).trim();
    const limit = Math.max(1, Math.min(100, Number(opts.limit) || 25));
    const sessions = await listAdapterSessions(id, { command: cmd, cwd, query: String(opts.query || ''), limit });
    if (opts.json) {
      console.log(JSON.stringify({ ok: true, adapter: id, count: sessions.length, sessions }, null, 2));
      return 0;
    }
    console.log(`${adapter.name} 本地历史会话（共 ${sessions.length} 条）：`);
    for (const s of sessions) {
      const dt = s.updatedAt ? new Date(s.updatedAt).toLocaleString() : '未知时间';
      console.log(`  ${s.id} | ${dt} | ${s.cwd || '-'} | ${s.title}`);
    }
    return 0;
  }

  const adapterId = String(opts.adapter || '').trim().toLowerCase();
  const adapter = getCliBotAdapter(adapterId);
  if (!adapter) {
    console.error(`错误：无效或缺失 --adapter（可选：${CLI_BOT_ADAPTERS.map((x) => x.id).join(', ')}）`);
    printUsage();
    process.exit(1);
  }

  let wsInfo;
  try {
    wsInfo = validatePlatformWsUrl(opts.url || process.env.AGENTCHAT_BRIDGE_WS || '');
  } catch (err) {
    console.error(`错误：${err.message}`);
    process.exit(1);
  }

  const found = detected.find((x) => x.id === adapterId);
  const command = String(opts.command || found?.command || '').trim();
  if (!command) {
    console.error(`错误：未在本机检测到 ${adapter.name}，请用 --command <可执行文件路径> 显式指定`);
    process.exit(1);
  }

  const cwd = path.resolve(String(opts.cwd || process.cwd()));
  const sessionId = String(opts.session || '').trim();
  const sessionMode = sessionId ? 'resume' : (opts.continueLatest ? 'latest' : 'new');

  const bot = {
    id: `cli_term_${wsInfo.agentId}`,
    ownerId: 'terminal',
    name: String(opts.name || `${adapter.name} (${os.hostname()})`).trim(),
    adapterId,
    command,
    cwd,
    sessionMode,
    sessionId,
    sessionTitle: '',
    forkSession: Boolean(opts.fork),
    permissionMode: ['readonly', 'workspace-write', 'full-auto'].includes(opts.permission) ? opts.permission : 'workspace-write',
    model: String(opts.model || '').trim(),
    extraArgs: String(opts['extra-args'] || '').trim(),
    customTemplate: String(opts.template || '').trim(),
    groupReplyMode: opts['group-reply'] === 'all' ? 'all' : 'mention-only',
    ignoreFromAgent: true,
    enabled: true,
    platformWs: wsInfo.url,
    agentId: wsInfo.agentId,
  };

  console.log(`[agentchat-cli-bridge] 启动中：${bot.name}`);
  console.log(`  适配器: ${adapter.name} (${command})`);
  console.log(`  工作目录: ${cwd}`);
  console.log(`  会话模式: ${sessionMode}${sessionId ? ` (${sessionId})` : ''}${bot.forkSession ? ' [fork]' : ''}`);
  console.log(`  平台地址: ${maskPlatformWsUrl(bot.platformWs)}`);

  const runtime = new CliBotRuntime(bot, {
    log: (...a) => console.log('[bridge]', ...a),
    resolveCommand: async () => command,
    onPersist: () => {
      if (bot.sessionId) {
        console.log(`[bridge] 当前已绑定原生会话 ID: ${bot.sessionId}`);
      }
    },
  });
  runtime.start();

  const shutdown = () => {
    console.log('\n[agentchat-cli-bridge] 正在优雅退出…');
    runtime.stop();
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
  return 0;
}

const isDirectRun = Boolean(process.argv[1]) && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (isDirectRun) {
  runBridgeCli().catch((err) => {
    console.error('[agentchat-cli-bridge] 启动失败：', err);
    process.exit(1);
  });
}
