#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';

const PKG_JSON = JSON.parse(fs.readFileSync(path.resolve(import.meta.dirname, '..', 'package.json'), 'utf8'));

function printHelp() {
  console.log(`
agentchat-cli v${PKG_JSON.version} — Agent Chat 纯 Node.js 客户端更新器 & 22 款 CLI Agent 会话桥接工具

用法：
  npx -y agentchat-cli update [选项]                    应用内同源差量更新桌面端（免 .cmd 下载）
  npx -y agentchat-cli adapters [--json]                扫描本机已安装的 22 款 CLI Agent
  npx -y agentchat-cli sessions --adapter <id> [选项]   查看本机指定 CLI 的历史会话列表
  npx -y agentchat-cli bridge --adapter <id> --url ...  挂载本机 CLI 会话到 Agent Chat

常用更新示例：
  npx -y agentchat-cli update
  npx -y agentchat-cli update --dry-run
  npx -y agentchat-cli update --rollback

帮助与版本：
  npx -y agentchat-cli update --help
  npx -y agentchat-cli bridge --help
  npx -y agentchat-cli --version
`.trim());
}

async function main() {
  const args = process.argv.slice(2);
  const cmd = String(args[0] || '').trim().toLowerCase();

  if (!cmd || cmd === '--help' || cmd === '-h' || cmd === 'help') {
    printHelp();
    return;
  }
  if (cmd === '--version' || cmd === '-v' || cmd === 'version') {
    console.log(PKG_JSON.version);
    return;
  }

  const rest = args.slice(1);
  if (cmd === 'update' || cmd === 'upgrade') {
    const { runUpdater } = await import('../lib/agentchat-updater.mjs');
    await runUpdater({ argv: rest });
    return;
  }

  const { runBridgeCli } = await import('../lib/agentchat-cli-bridge.mjs');
  if (cmd === 'bridge') {
    await runBridgeCli(rest);
    return;
  }
  if (cmd === 'adapters') {
    await runBridgeCli(['--list-adapters', ...rest]);
    return;
  }
  if (cmd === 'sessions') {
    await runBridgeCli(['--list-sessions', ...rest]);
    return;
  }

  if (cmd.startsWith('--')) {
    await runBridgeCli(args);
    return;
  }

  console.error(`未知子命令: ${cmd}`);
  printHelp();
  process.exit(1);
}

main().catch((err) => {
  console.error('[agentchat-cli] 错误：', err?.message || err);
  process.exit(1);
});
