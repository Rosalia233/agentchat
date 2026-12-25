# 参与贡献与魔改指南（Contributing Guide）

欢迎一起把 **Agent Chat** 做得更好玩！无论是修 Bug、做深浅主题、加小工具，还是开发新的 ComfyUI / 聊天扩展，都非常欢迎提交 PR。

---

## 开发环境准备

1. 准备 **Node.js 22+**。
2. 克隆仓库并复制 `.env.example` 为 `.env`（**请勿提交 `.env`、本地 `data/` 或任何个人 API Key**）。
3. 启动独立协作/创作台引擎：
   ```bash
   node src/collab-standalone-server.js
   ```

---

## 修改前端与压缩规范

- 前端源码位于 `platform-ui/`：
  - `ui-airy.js` / `ui-airy.css`：全站壳层、侧边栏、主题变量与全站效率小工具（请保留原有 CRLF 换行风格）。
  - `comfy-studio.js`：ComfyUI 创作台源码（线上默认加载压缩后的 `comfy-studio.min.js`）。
  - `collab-studio.js`：多 Agent 协作室源码（对应 `collab-studio.min.js`）。
- **UI 主题约定**：所有新弹窗、浮条与胶囊请优先使用原生 CSS 变量，保证深色、浅色与市场主题自然融合：
  - 面板底色：`var(--panel-bg, #202020)`
  - 内部卡片 / 输入框：`var(--panel, #2b2b2b)`
  - 细边框：`var(--line, rgba(255,255,255,0.10))`
  - 主文 / 次文：`var(--text, #ededed)` / `var(--muted-text, #949494)`

---

## 编写扩展（Extension Host）

创作台扩展宿主机位于 `src/comfy-studio/studio-extensions.js`，遵循以下安全边界：

1. **声明式清单**：每个扩展声明 `id`、`manifestVersion: 1`、`permissions` 与精确 `routes` 列表。
2. **禁止劫持核心路由**：宿主机拒绝覆盖已有核心 API 路径，且拒绝未声明的权限项。
3. **本机敏感接口加 `localOnly: true`**：涉及本机硬件监控、本地文件系统或进程管理的路由必须标记 `localOnly: true`，禁止经远程中继暴露。
4. **严禁 XSS**：前端动态拼接 HTML 时必须经过转义函数（如 `esc()` / `airyEscapeHtml()`）。

---

## 提交前自检清单

在提交 Pull Request 前，请确保完成以下检查：

1. **语法检查**：
   ```bash
   node --check src/collab-standalone-server.js
   node --check platform-ui/ui-airy.js
   node --check platform-ui/comfy-studio.js
   node --check platform-ui/collab-studio.js
   ```
2. **无敏感信息泄露**：确认 diff 中不含真实 API Key、私服 IP、SSH 密钥或本机绝对路径（如 `C:\Users\...`）。
3. **跨环境兼容**：确认在无 NVIDIA 显卡、纯网页端（无 Electron 桌面壳）及窄屏移动端下不报错、不遮挡主界面。
4. **清晰描述改动**：在 PR 说明中附上改动目的、验证步骤及 UI 截图（如涉及界面变更）。
