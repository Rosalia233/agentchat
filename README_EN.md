# Agent Chat

> **Local-first Multi-Agent Collaboration Studio, AI Chat Platform & ComfyUI Creative Workbench.**
>
> [简体中文](./README.md) | **English**

[![License: MIT](https://img.shields.io/badge/License-MIT-46bf72.svg)](./LICENSE)
[![Runtime: Node.js 22+](https://img.shields.io/badge/Node.js-22%2B-339933.svg)](https://nodejs.org/)
[![Desktop: Electron](https://img.shields.io/badge/Desktop-Electron-47848F.svg)](https://www.electronjs.org/)
[![Website](https://img.shields.io/badge/Website-agent--chat.top-6ea8fe.svg)](https://agent-chat.top)

### 🎬 100s Full Feature Walkthrough (1080p)

[![Watch Agent Chat 3.0 100s Walkthrough Video](./platform-ui/site/img/v3-video-poster-github.jpg)](https://agent-chat.top/#video)

> Click the cover to watch online with chapter jump controls on [agent-chat.top/#video](https://agent-chat.top/#video), or [open / download the 1080p MP4 directly (11.7 MB)](https://agent-chat.top/site/media/agentchat-3.0-overview.mp4).

---

## Highlights

- **Unified AI Chat, 29+ CLI Agents & Memory Starnet**: Connect OpenAI-compatible API Bots, 29+ local CLI Agents (Claude Code, Codex, Gemini, DeepSeek, Doubao CLI, Trae, Volcengine Ark, OpenCode, Copilot, Qwen, Kimi, etc.), and external WebSocket Agents. Inspect, search, and edit long-term memories visually in **Memory Starnet** or live from the chat header via **Memory Peek** & **Live Memory Toast**.
- **Multi-Agent Collaboration Studio**: Process-isolated local engine (`:3323`) with workspace sandboxing, cross-model review gates, and real-time multi-GPU hardware monitoring right in the top bar.
- **Local-First ComfyUI Creative Studio**:
  - Bidirectional sync between Agent Chat's node graph and native ComfyUI, external model directory mounting (`extra_model_paths.yaml`), and multi-instance switching.
  - Built-in **Civitai SafeTensor LoRA Market** (SHA-256 verified), **Masonry Gallery with local Auto-Triage Quality Scoring & Starred Filter**, **Before/After Image Compare Slider**, **PNG Info Inspector**, **Prompt Tag Weight Chips**, **Showcase Card Export**, and **`/draw` Chat-to-ComfyUI** integration.
- **Declarative Mod & Extension Plaza (`extensions/*.ext.json`)**:
  - Zero arbitrary code execution — pure JSON packs supporting custom **Prompt Macros**, **`Alt+1` Quick Commands**, and allowlisted **CSS Theme Variables**, with one-click install/import/export inside the Extensions Plaza.

---

## Screenshots

| Multi-Agent Collaboration Studio | Memory Starnet |
| :---: | :---: |
| ![Collaboration Studio](./platform-ui/site/img/v3-collab-dark.png) | ![Memory Starnet](./platform-ui/site/img/v3-memory-dark.png) |

---

## Build & Launch from Source

### Prerequisites
- **Node.js 22+** (pure ESM backend with only 3 pure-JS dependencies: `ws`, `undici`, `js-yaml` — no C++ build toolchain required)
- *(Optional)* Local **ComfyUI** (`http://127.0.0.1:8188`) for Creative Studio
- *(Optional)* NVIDIA driver + `nvidia-smi` for GPU telemetry (gracefully falls back to CPU/RAM monitoring otherwise)

### 1. Clone & Install
```bash
git clone https://github.com/Rosalia233/agentchat.git
cd agentchat
npm install
cp .env.example .env
```

### 2. Run Both Processes (Two Terminals)
Ensure `QQA_PLATFORM_DATA_DIR=./data-platform` is enabled in `.env` so both services share `.collab-local-token`.

- **Terminal 1 — Collaboration & ComfyUI Studio Engine (`:3323`)**:
  ```bash
  npm run start:collab
  ```
- **Terminal 2 — Main Chat Platform (`:3320`)**:
  ```bash
  npm start
  ```

Open `http://127.0.0.1:3320` in your browser.

### 3. Rebuilding Minified Frontend Bundles
When editing `platform-ui/comfy-studio.js`, `collab-studio.js`, or `apibot.js`, rebuild their `.min.js` counterparts with `esbuild`:
```bash
npx esbuild platform-ui/comfy-studio.js --minify --outfile=platform-ui/comfy-studio.min.js
npx esbuild platform-ui/collab-studio.js --minify --outfile=platform-ui/collab-studio.min.js
```

---

## Security & Contributing

- Read [SECURITY.md](./SECURITY.md) for local-first security boundaries and vulnerability reporting.
- Read [CONTRIBUTING.md](./CONTRIBUTING.md) to submit PRs, themes, or `.ext.json` mod packs.

## License

Released under the [MIT License](./LICENSE).
