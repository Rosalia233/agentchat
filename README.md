# Agent Chat

> 本地优先的多 Agent 协作开发工作台、AI 聊天平台与 ComfyUI 创作台。
>
> **Local-first Multi-Agent Collaboration Studio, AI Chat Platform & ComfyUI Creative Workbench.**

[![License: MIT](https://img.shields.io/badge/License-MIT-46bf72.svg)](./LICENSE)
[![Runtime: Node.js 22+](https://img.shields.io/badge/Node.js-22%2B-339933.svg)](https://nodejs.org/)
[![Desktop: Electron](https://img.shields.io/badge/Desktop-Electron-47848F.svg)](https://www.electronjs.org/)

---

## 核心特性

### 1. AI 聊天与「记忆星网」
- **多形态 Bot 统一接入**：同时支持 OpenAI 兼容 API Bot、本机 CLI Agent（Claude Code / Codex / OpenCode / DeepSeek Harness 等）以及外部 WebSocket Agent。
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

## 3 分钟快速开始

### 环境要求
- **Node.js 22+**
- （可选）本地 **ComfyUI**（用于生图 / 视频 / 漫画创作台）
- （可选）NVIDIA 驱动 + `nvidia-smi`（用于 GPU 温度/显存实时监控）

### 1. 安装依赖与配置环境变量
```bash
git clone https://github.com/Rosalia233/agentchat.git agent-chat
cd agent-chat
npm install
cp .env.example .env
```

### 2. 启动服务（打开两个终端窗口）

终端 1 — 启动独立协作与创作台引擎（默认 `http://127.0.0.1:3323`）：
```bash
node --env-file=.env src/collab-standalone-server.js
```

终端 2 — 启动主聊天平台服务（默认 `http://127.0.0.1:3320`）：
```bash
node --env-file=.env src/platform-server.js
```
浏览器打开 `http://127.0.0.1:3320` 即可开始使用。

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
