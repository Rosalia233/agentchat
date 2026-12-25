# agentchat-cli

Pure Node.js (>= 20) CLI toolkit for **Agent Chat**:

1. **Zero-`.cmd` Delta Updater (`agentchat-cli update`)**
   Fetches verified `.delta` / `.asar.br` patches over HTTPS, reconstructs `resources/app.asar` with SHA-256 verification, backs up to `app.asar.bak`, and supports instant `--rollback`. Never triggers browser `.cmd` / PowerShell SmartScreen downloader warnings.

2. **22-Adapter CLI Bot Bridge (`agentchat-cli bridge` / `adapters` / `sessions`)**
   Detects installed AI coding agents (`claude`, `codex`, `agy`, `deepseek`, `gemini`, `cursor-agent`, `opencode`, `qwen`, `kimi`, `workbuddy`, `qoder`, `zcode`, `openclaw`, `cline`, `aider`, `goose`, `amp`, `droid`, `pi`, `kiro`, `grok`, `custom`), lists bounded native session histories, and attaches them to Agent Chat with seamless `--session` / `--continue` resume.

## Quick Usage

```bash
# Update desktop app via verified delta patch
npx -y agentchat-cli update

# Scan all 22 CLI adapters on this machine
npx -y agentchat-cli adapters

# List local sessions for an adapter
npx -y agentchat-cli sessions --adapter codex

# Attach a CLI session to Agent Chat
npx -y agentchat-cli bridge --adapter codex --continue --url "<wss://...>"
```

## Sync & Publish

```bash
cd packages/agentchat-cli
npm run sync
npm publish
```
