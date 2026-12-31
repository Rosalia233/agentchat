# Agent Chat

> 本地优先的多 Agent 协作开发工作台、AI 聊天平台与 ComfyUI 创作台。
>
> **简体中文** | [English](./README_EN.md)

[![License: MIT](https://img.shields.io/badge/License-MIT-46bf72.svg)](./LICENSE)
[![Runtime: Node.js 22+](https://img.shields.io/badge/Node.js-22%2B-339933.svg)](https://nodejs.org/)
[![Desktop: Electron](https://img.shields.io/badge/Desktop-Electron-47848F.svg)](https://www.electronjs.org/)
[![Website](https://img.shields.io/badge/官网-agent--chat.top-6ea8fe.svg)](https://agent-chat.top)

### 🎬 100 秒全玩法导览视频（1080p · 有声）

[![观看 Agent Chat 3.0 100 秒全玩法介绍视频](./platform-ui/site/img/v3-video-poster-github.jpg)](https://agent-chat.top/#video)

> 点击封面前往官网在线播放（支持章节跳转），或[直接播放 / 下载 1080p 原片 (MP4 · 11.7 MB)](https://agent-chat.top/site/media/agentchat-3.0-overview.mp4)。

| 多 Agent 协作开发室 | Bot 长期记忆星网 |
| :---: | :---: |
| ![协作开发室](./platform-ui/site/img/v3-collab-dark.png) | ![记忆星网](./platform-ui/site/img/v3-memory-dark.png) |

---

## 核心特性

### 1. AI 聊天与「记忆星网」
- **多形态 Bot 与 29+ CLI 统一接入**：同时支持 OpenAI 兼容 API Bot、29+ 本机 CLI Agent（Claude Code / Codex / Gemini / DeepSeek / 豆包 CLI / Trae / 火山方舟 Ark / OpenCode / Copilot / Qwen / Kimi 等）以及外部 WebSocket Agent。
- **长期记忆星网（Memory Starnet）**：可视化浏览、检索与编辑每个 Bot 的人设与长期记忆；聊天顶栏内置**「记忆透视」小窗**，随时秒查当前 Bot 记住了什么。
- **效率增强套件**：`Alt+1` 全局命令面板、聊天划词浮条（引用追问 / 送进创作台 / 复制）、会话上下文 Token 与回复速率仪表、全局连接延迟与服务状态小窗。

### 2. 多 Agent 协作开发室（Collaboration Studio）
- **物理进程隔离**：独立协作引擎（默认 `:3323`）与聊天主网关分离，避免长任务阻塞消息收发。
- **可控权限与多 Agent 编排**：支持工作区目录绑定、只读/受限/完全执行权限分级、多角色分工协作与实时进度流。
- **顶栏硬件监控联动**：协作室内直接弹出多卡 GPU / CPU / 内存实时状态小窗，随时掌握本机算力负载。

### 3. 本地优先 ComfyUI 创作台（Creative Studio）
- **原生双向工作流同步**：支持可视化节点图、一键推送到原生 ComfyUI 编辑、以及从原生画布反向同步回创作台；支持导入用户已有本地模型目录（`extra_model_paths.yaml` 自动隔离挂载）。
- **LoRA 角色库与 Civitai 市场**：内置 Civitai SafeTensor 安全检索（自动校验 SHA-256 与触发词元数据），支持一键导入到本地 LoRA 库。
- **多实例 & 硬件监控**：支持管理多个本机/局域网 ComfyUI 实例，内置多卡 GPU 温度/显存/功耗波形监控与安全显存释放。
- **创作者效率小工具**：
  - **迷你队列与 `it/s` 测速小窗**：实时查看排队进度、采样速度与一键打断。
  - **双图卷帘对比滑块**：`1× / 2× / 3×` 同步缩放对比成品细节。
  - **PNG 咒语反查**：拖入任意 ComfyUI / A1111 PNG 原图，秒拆正负向提示词、Seed、底模与 LoRA 并一键回填。
  - **提示词胶囊调权**：鼠标滚轮 `±0.05` 调权重、单击临时静音做 A/B 对照、一键去重。
  - **成品参数展示卡导出**：纯本地 Canvas 一键生成深炭灰质感横版参数展示卡 PNG。

### 4. 宿主机受控扩展架构（Extension Host）
- `src/comfy-studio/studio-extensions.js` 提供声明式扩展注册表（权限白名单、精确路由表、核心路由防劫持、原子启停配置）。
- 内置 Civitai LoRA 源、多 ComfyUI 实例管理与硬件健康监控均作为标准扩展挂载，便于社区二次开发与魔改。

---

## 系统架构

```mermaid
flowchart LR
    UI["Desktop (Electron) / Web UI<br/>platform-ui/"]
    GW["Chat Platform Gateway<br/>:3320"]
    CE["Standalone Collab & Studio Engine<br/>src/collab-standalone-server.js :3323"]
    EXT["Extension Host<br/>studio-extensions.js"]
    COMFY["Local / LAN ComfyUI<br/>:8188"]
    HW["System & GPU Monitor<br/>nvidia-smi / os.cpus"]

    UI -->|WebSocket / HTTP| GW
    UI -->|Local Loopback / Relay| CE
    CE --> EXT
    EXT --> COMFY
    EXT --> HW
```

---

## 本地建置与启动指南

### 方式 A：普通用户（免折腾环境）
直接前往官网 [agent-chat.top](https://agent-chat.top) 下载 Windows 直装版 / Android APK，打开即可使用，支持应用内增量更新。

### 方式 B：开发者从源码运行（Web + 本地协作/创作台引擎）

#### 1. 环境前置
- **Node.js 22+**（后端纯 ESM，仅 3 个纯 JS 依赖 `ws`、`undici`、`js-yaml`，**无需 C++ 编译工具链**）
- （可选）本地 **ComfyUI**（默认监听 `http://127.0.0.1:8188`，仅创作台需要）
- （可选）NVIDIA 驱动 + `nvidia-smi`（仅 GPU 监控需要；无独显时自动降级为 CPU/内存监控）

#### 2. 克隆代码并安装依赖
```bash
git clone https://github.com/Rosalia233/agentchat.git
cd agentchat
npm install
```

#### 3. 创建 `.env`（关键：让两个进程共用同一数据目录）
- **Windows (PowerShell)**：
  ```powershell
  Copy-Item .env.example .env
  ```
- **macOS / Linux**：
  ```bash
  cp .env.example .env
  ```
> 请确保 `.env` 中的 `QQA_PLATFORM_DATA_DIR=./data-platform` 未被注释。聊天主服务（`:3320`）与独立协作引擎（`:3323`）需要读取同一目录下的 `.collab-local-token` 才能完成本机鉴权。

#### 4. 启动两个服务进程（开两个终端窗口）
- **终端 1 — 启动独立协作室 & ComfyUI 创作台引擎（`:3323`）**：
  ```bash
  npm run start:collab
  ```
- **终端 2 — 启动聊天主服务（`:3320`）**：
  ```bash
  npm start
  ```
启动成功后，浏览器访问 `http://127.0.0.1:3320` 即可注册账号并使用。

#### 5. 修改前端代码后的重新压缩（避坑必看）
`platform-ui/index.html` 默认加载压缩后的 `*.min.js`（如 `app.min.js`、`comfy-studio.min.js`、`collab-studio.min.js`、`apibot.min.js`），**而 `ui-airy.js` 与 `cli-bot-ui.js` 直接加载源码**。
如果你修改了需要压缩的前端文件，请用 `esbuild` 重新生成对应 `.min.js` 再 `Ctrl+R` 强制刷新：
```bash
npx esbuild platform-ui/comfy-studio.js --minify --outfile=platform-ui/comfy-studio.min.js
npx esbuild platform-ui/collab-studio.js --minify --outfile=platform-ui/collab-studio.min.js
npx esbuild platform-ui/apibot.js --minify --outfile=platform-ui/apibot.min.js
```

#### 6. 常见问题排查
- **原生 ComfyUI 双向同步工作流（含外部导入的 JSON 工作流）**：
  1. 在创作台打开任意工作流后，点击顶栏 **「原生 ComfyUI ↗」**，Agent Chat 会把该工作流自动写入原生 ComfyUI 的 `userdata/workflows/`，并命名为 `AgentChat_<工作流名>_<短ID>.json`（绝不覆盖你原有的原生工作流）。
  2. 打开原生 ComfyUI 左侧栏 **「工作流程 / Workflows」**，如果之前就开着页面先点右上角 **↻ 刷新**，即可看到并打开该 `AgentChat_*.json` 进行自由连线编辑。
  3. 改完后在原生 ComfyUI 点一次 **「运行」**，再回到 Agent Chat 创作台点击 **「↙ 从原生同步」** 即可另存或安全覆盖回创作台。
- **提示「本机 Bot 授权无效」或「电脑协作引擎暂时离线」**：检查终端 1（`:3323`）是否已启动，以及两个终端是否都加载了 `.env` 且共用同一个 `QQA_PLATFORM_DATA_DIR`。
- **端口冲突（`EADDRINUSE`）**：在 `.env` 中修改 `QQA_PLATFORM_PORT`（默认 `3320`）或 `QQA_COLLAB_PORT`（默认 `3323`）。
- **只做轻量魔改不想跑源码**：直接打开客户端「创作台 → 工具 → 扩展与魔改 → 生成入门模板」，修改本地 `extensions/my-first-mod.ext.json` 后点「重新扫描」即可热生效。

> 安全提示：「本地优先」不代表完全离线；配置外部模型 API 或联网功能时，相关请求会发往你所配置的第三方服务商。详见 [SECURITY.md](./SECURITY.md)。

---

## 仓库目录速览

```text
agent-chat/
├── src/                        # 服务端核心与本地引擎
│   ├── collab-standalone-server.js   # 独立协作室与创作台引擎 (:3323)
│   ├── platform-collab.js            # 多 Agent 协作编排核心
│   └── comfy-studio/                 # ComfyUI 创作台后端模块与扩展宿主机
│       ├── studio-extensions.js      # 声明式扩展宿主机
│       ├── civitai-client.js         # Civitai SafeTensor 检索与安全下载
│       ├── comfy-profiles.js         # 多 ComfyUI 实例管理
│       └── system-monitor.js         # 多卡 GPU / CPU / 内存健康监控
├── platform-ui/                # Web / Electron 共用前端界面
│   ├── app.js / ui-airy.js           # 聊天主界面、主题系统与全站小工具
│   ├── collab-studio.js              # 多 Agent 协作室前端
│   ├── comfy-studio.js               # 创作台前端工作台与小工具
│   └── memory-hub.js                 # 记忆星网可视化
├── electron/                   # Electron 桌面端壳与本地桥接
├── .env.example                # 自部署环境变量模板
├── CONTRIBUTING.md             # 贡献与扩展开发指南
└── LICENSE                     # MIT 开源协议
```

---

## 开源路线图

- [x] **阶段 1**：开源前体检（清理硬编码 IP/路径、`.gitignore`、`.env.example`、`MIT LICENSE`、`README` & `CONTRIBUTING`）
- [x] **阶段 2**：可视化「扩展与魔改中心」+ 用户本地 `extensions/` 目录热加载与官方插件模板
- [x] **阶段 3**：创作台一键分享互动咒语卡片到群聊（支持一键同款复刻）+ 瀑布流作品墙与星标筛选
- [x] **阶段 4**：Bot 对话直连本机 ComfyUI 出图联动 + 长期记忆实时轻提示

---

## 参与贡献

欢迎提 Issue、提交 PR、制作主题或编写自定义扩展！开始前请先阅读 [CONTRIBUTING.md](./CONTRIBUTING.md)。

### 贡献者致谢
- **山中晨雾** — 深度排查并反馈外部 `raw` 模式 ComfyUI 工作流参数同步、协作室自定义 OpenAI 接口切换与本地思考模型兼容性等关键改进。

## License

本项目采用 [MIT License](./LICENSE) 开源。
