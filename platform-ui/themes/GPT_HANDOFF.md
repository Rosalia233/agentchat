# AgentChat「Cozy Pixel-Craft × Airy 空气感像素手账」UI 美术交接文档（致 GPT）

> **协作分工定位**：前序工程已将 **前端布局重构、交互动效、防遮挡修复、响应式适配与主题打包引擎** 全部落地并验证通过；本交接文档由我方（审美总监 / 前端架构）向你（**GPT 美术主笔 / 像素与插画绘制**）提供设计语言、槽位红线、色板 Token 与一键替换路径。你**不需要推翻现有前端布局**，只需专攻**高完成度像素装饰件、Q 版侧栏立绘与右下角陪伴式插画**。

---

## 一、项目定位与审美定调

### 1.1 原版灵魂：为什么用户喜欢「雪绒鲸帽 · 冬日茶会」
以用户目前正在使用的桌面主题为审美原点，其真正打动人的设计语言可以概括为 **「低打扰的卧室陪伴感 + 手工感像素镶边」**：
1. **右下角陪伴式安睡插画（非满屏重贴图）**：插画安静退守在聊天区右下角，左边缘和上边缘通过柔和渐变隐入纯净背景，让左侧 70% 对话文字区维持高对比度、零噪点、久看护眼的空气感。
2. **细腻的手工像素边框与花边**：聊天气泡外框的 9-slice 像素绣线框、顶栏与输入区边缘的挂坠花边、顶栏右上角一只小小的趴边像素小宠，让工具软件像一本会呼吸的手账本。
3. **侧栏个人名片微缩舞台（`.profile`）**：在用户信息区下方用扇形波浪蕾丝收边，左侧轻放一杯热茶与一句短标语，右侧站着一只像素 Q 版陪伴角色。
4. **低饱和护眼主调 + 微量暖金点缀**：整页大面积留白使用浅雾蓝/浅粉/浅青瓷或深海藏青，再用 `< 5%` 面积的暖金星点（`#e8b954` / `#f0c56e`）提气。

### 1.2 前端已完成并验证的「Airy 减负升级」（保留不动）
以下结构与交互问题已在 `D:\AgentChat-LocalBots\agentchat-app\platform-ui\`（`index.html`、`ui-airy.css`、`ui-airy.js`）完成改造，并通过 `1440×900` 与 `390×844` 浏览器双端零报错验证（`0` console error、`0` HTTP 404）：
- **修复原图视觉 Bug**：
  - 锁定 `.conversations` 滚动层级并用毛玻璃隔离 `.side-footer`，彻底消除聊天列表穿透底部状态栏、与“设置/退出”文字重叠的问题。
  - 将原先臃肿的多行 `.side-actions`（添加 Bot / 加好友 / 加群 / 建群 + 鱼缸 + 问题反馈）收敛为整齐的**单行快捷条**；`.list-tabs` 收紧为分段胶囊；全局静态按钮统一为 `1.8px` 细线 SVG 图标（`.airy-ico`）。
- **新增结构与交互能力**：
  - 4 分钟内同发送者连续消息自动折叠头像与时间戳并合并内侧圆角（Telegram 气泡节奏）。
  - `Ctrl+K` / `⌘K` 快捷切换弹窗（`#airy-cmdk`）与设置内 5 套主题画廊卡片（`#airy-wp-presets`）。
  - 悬浮式卡片聊天画布（`10px` 桌面 / `7px` 手机像素 9-slice 边框 + 自动适配深浅色模式）。

### 1.3 当前版本仅剩的美术短板（GPT 的主战场）
为了先跑通整套前端架构与一键导出机制，目前部分主题素材是由代码临时生成的占位品，视觉上有以下 **3 个明确短板需要你接手精修**：
1. **程序 SVG 小件偏积木感**：`themes/pixel/` 下的手写代码 SVG（尤其是 `sakura-cat` / `matcha-study` / `amber-cafe` 的 `stage-*.svg` 侧栏小人、`pet-*.svg` 顶栏小宠、以及通用感较强的 `frame-*.svg` / `trim-*.svg`）缺乏真正的像素手绘体积感、渐变阴影（AA / Hue Shifting）与可爱度，和原版 `stage-winter-whale.webp` 精细度不在同一梯队。
2. **新主题 3:2 角标画风尚待统一**：`sakura-teatime-corner.jpg`、`matcha-study-corner.jpg`、`amber-cafe-corner.jpg` 目前偏轻水彩，建议重构或重绘为与「雪绒鲸帽」一致的 **日系厚涂/赛璐璐微粒感卧室陪伴插画**（同一位画师的系列质感）。
3. **设置卡片缩略图构图裁切**：`winter-whale` 在 `#airy-wp-presets` 卡片缩略图（`54px` 高）因默认渐变覆盖或居中裁切导致睡颜人物露脸不够明显（开发侧也会顺手把缩略图改为 `right bottom / cover`，同时也希望你在重绘其余主题时让主体中心落在右下 `58% × 58%` 区域内）。

---

## 二、6 大绘图槽位精确规格表（硬约束）

> **重要**：当前 `ui-airy.css` 与 `themes/market/*.json` 直接通过以下 **6 个 CSS 自定义属性**驱动视觉。只要你输出的素材严格符合对应画布比例、透明底要求与安全区，就能无缝接入现有代码。

| CSS 变量槽位 | DOM 宿主与位置 | CSS 渲染规格 | 推荐交付规格与格式 | 构图与美术红线 |
| :--- | :--- | :--- | :--- | :--- |
| `--px-wall` | `.conversation::before`<br>右下角陪伴插画 | `right: 0; bottom: 70px;`<br>`width: min(72%, 620px);`<br>`aspect-ratio: 3 / 2;`<br>`opacity: 0.86`（移动端 `width: 94%; bottom: 62px`） | **3:2 横图**<br>`1536×1024` 或 `1200×800`<br>JPG/WebP（压缩后建议 `≤ 150 KB`） | **左上 40% 必须极简干净或接近主题底色 `--px-canvas-bg`！** 代码会在左 `0%→38%` 和上 `0%→42%` 施加双向渐变淡出遮罩。核心人物/卧室景物必须放在**右下 58%×58% 象限**，距右/下边缘留 `6–8%` 呼吸边距，避免被输入框顶边花边裁头或被气泡挡脸。 |
| `--px-stage` | `.profile::after`<br>侧栏名片右下舞台 | `right: 12px; bottom: 8px;`<br>`width: 146px; height: 54px;`<br>`background: ... right bottom / contain no-repeat;`<br>`image-rendering: pixelated;`（移动端 `122×46px`；含上下 2px 轻呼吸动效） | **严格透明底 PNG/WebP**<br>原生像素网格 `146×54` 或 `292×108`（2x）<br>（禁止抗锯齿虚边） | 整体是**横宽扁条状小舞台**：左侧轻放小件静物（热茶杯/茶壶/书本/笔记本），右侧站立 Q 版像素小人或蜷睡宠物（高不超过 `54px` 框）。底部留 2px 地面投影；**最左侧与上方避让 `--px-tagline`（位于左下 `left: 15px; bottom: 16px`）**。 |
| `--px-pet` | `.chat-header::after`<br>顶栏右上角趴边小宠 | `right: 12px; bottom: 8px;`<br>`width: 34px; height: 24px;`<br>`background: ... center / contain no-repeat;`<br>`image-rendering: pixelated;`（移动端 `28×20px`） | **严格透明底 PNG / SVG**<br>像素网格 `34×24` 或 `68×48` | 小宠朝左趴/卧，体积小巧辨识度高（小鲸鱼喷水、粉樱猫蜷睡、头顶嫩芽的奶油猫、围围巾的小猫头鹰）。**禁止使用纯黑 `#000000` 描边**，统一用比填充色深 2–3 阶的主题暗色（Hue Shifted Outline）。 |
| `--px-frame` | `.conversation` 外框<br>9-Slice 像素相框 | `border: 10px solid transparent;`<br>`border-image: var(--px-frame) 16 / 10px / 0 round;`（移动端 `7px`） | **严格 `48×48` 像素 PNG 或 SVG**<br>切片线固定在上下左右各 `16px` | 1. 四角 `16×16`：放主题专属徽章/蝴蝶结/蔷薇结/贝壳；<br>2. 四边中段 `16px`：必须**可无缝 `round` 平铺**的双线绣边 + 微小星点；<br>3. 中心 `16×16`：保持主题主底色或透明。 |
| `--px-trim` | `.chat-header` 底边<br>`.composer-area` 顶边 | `background-size: 96px 20px;`<br>`background-repeat: repeat-x;`（移动端 `84px 18px`） | **严格透明底横向无缝平铺 PNG / SVG**<br>`96×20` 或 `192×40` | **顶边靠上（y=2..6）为贯穿整条的细蕾丝链条**，下方悬垂主题小挂坠（小蝴蝶结、珍珠滴、小猫爪、咖啡豆、星星），底部留 `4px` 净空以免贴死文字/气泡。 |
| `--px-pattern` | `.sidebar` & `.conversation::after` | `background-size: 220px 180px;`<br>`background-repeat: repeat;` | **透明底无缝平铺 PNG / SVG**<br>`220×180` | **极度克制**：仅放 5–7 枚零星小十字星与 2px 微光斑，有效像素总面积 `≤ 5%`，低透明度（浅色 `0.30–0.36`，深色 `0.26–0.30`），绝不抢正文视线。 |

---

## 三、5 套主题美学与色板圣经

> 前两套（`winter-whale` 与 `night-whale`）已有原画基底，可直接作为整套系列的**画风质量锚点**；后三套（`sakura-cat`、`matcha-study`、`amber-cafe`）是当前视觉质感提升的核心。

| 主题 ID / 名称 | 模式 & 强调色 | 画布 / 侧栏 / 边框 / 我方气泡 | 主题视觉主题 & 画面脚本（给 GPT 绘图用） | 当前状态与你的优先任务 |
| :--- | :--- | :--- | :--- | :--- |
| **`winter-whale`**<br>雪绒鲸帽 · 冬日茶会 | `light`<br>`#46569b` | `canvasBg`: `#f5f6fc`<br>`sidebarBg`: `rgba(239, 240, 251, 0.90)`<br>`border`: `#cdd6ee`<br>`bubbleOut`: `linear-gradient(145deg, #5768b3, #46569b)` | **画风基准**：浅雾蓝冬夜卧室，戴蓝鲸睡帽的少女趴在印花鲸鱼被窝安睡，窗外飘雪与暖黄床头灯。 | 原画已存在（`wall-winter-whale.webp`、`stage-winter-whale.webp`）。仅需可选精修 `frame` / `trim` / `pet` 细节以对齐手绘精致度。 |
| **`night-whale`**<br>蓝鲸夜航 · 深海星夜 | `dark`<br>`#59a6ff` | `canvasBg`: `#0d1422`<br>`sidebarBg`: `rgba(15, 22, 36, 0.92)`<br>`border`: `#243554`<br>`bubbleOut`: `linear-gradient(145deg, #2d558a, #21406b)` | **深色对照基准**：静谧深海星夜蓝鲸安睡，暗海蓝底配暖金像素星点与微弱荧光气泡，护眼低刺眼度。 | 原画已存在（`wall-night-whale.webp`、`stage-night-whale.webp`）。同样仅需精修像素挂件小件。 |
| **`sakura-cat`**<br>樱茶猫窝 · 小柚茶会<br>*(最高优先级)* | `light`<br>`#d9698f` | `canvasBg`: `#fdf6f9`<br>`sidebarBg`: `rgba(253, 244, 248, 0.90)`<br>`border`: `#efc8d7`<br>`bubbleOut`: `linear-gradient(145deg, #e57da0, #d9698f)` | **核心灵感 = 小柚（粉毛蓝粉异瞳猫耳）**：<br>- `--px-wall`：浅粉草莓牛奶色调温馨卧室，戴绒毛猫耳连帽睡衣的浅粉发少女抱三花/樱花玩偶趴在软被上打盹，右下床头暖灯、瓷茶杯、草莓马卡龙，左上大面积柔白雾樱渐变留白；<br>- `--px-stage`：左放草莓牛奶瓷杯+双层马卡龙小碟，右站一只真正可爱的 Q 版像素猫耳小柚（左眼莓粉 `#d94f7a`、右眼晴空蓝 `#4e94ea` 异瞳特征）；<br>- `--px-pet`：顶栏趴着一只软绵绵睡着的樱花猫。<br>- `--px-frame` / `trim`：粉樱缎带蝴蝶结 + 奶白珍珠挂坠。 | **P0 首改**：重绘 `--px-wall`（对齐雪绒鲸帽厚涂质感）、重绘透明底像素 `--px-stage`、`--px-pet`、升级 `--px-frame` 与 `--px-trim`。 |
| **`matcha-study`**<br>抹茶书房 · 午后晴窗 | `light`<br>`#3f9b7d` | `canvasBg`: `#f3f8f5`<br>`sidebarBg`: `rgba(241, 248, 244, 0.90)`<br>`border`: `#bfe0cd`<br>`bubbleOut`: `linear-gradient(145deg, #4cb08f, #3f9b7d)` | **午后森系清茶桌面**：<br>- `--px-wall`：浅青瓷抹茶绿午后晴窗书桌角（木质桌面、冒着微热的抹茶拿铁、摊开的笔记手账、一盆小绿植、一只在暖阳下打盹的奶白小猫），右下集中、左上清爽晨光留白；<br>- `--px-stage`：左侧陶瓷抹茶杯配木托碟+摊开小手账，右侧小陶盆嫩芽+蜷睡奶猫；<br>- `--px-pet`：头顶两片小绿叶的睡眼抹茶猫；<br>- `--px-frame` / `trim`：浅青瓷叶脉绣边 + 细金星铃兰挂坠。 | **P1 跟进**：重绘像素小舞台/小宠/花边，升级 `wall` 与整套系列画风统一。 |
| **`amber-cafe`**<br>暖灯夜读 · 深夜咖啡 | `dark`<br>`#e0803a` | `canvasBg`: `#141214`<br>`sidebarBg`: `rgba(22, 19, 19, 0.92)`<br>`border`: `#3c2e28`<br>`bubbleOut`: `linear-gradient(145deg, #a65c29, #7d431d)` | **深夜雨夜微光咖啡馆**：<br>- `--px-wall`：炭棕暗夜雨窗咖啡桌角（黄铜小台灯洒下琥珀暖光、一杯热拿铁拉花、旧精装书与怀表、一只披着格子小毯子的三花猫在暖光圈里打盹），暗灰紫左上留白无缝融入 `#141214`；<br>- `--px-stage`：左为琥珀咖啡杯，中为发光黄铜小台灯，右为叠放旧书与睡着的三花猫；<br>- `--px-pet`：戴深红小围巾的瞌睡猫头鹰/琥珀猫；<br>- `--px-frame` / `trim`：古铜焦糖像素雕花边 + 琥珀星灯挂坠。 | **P1 跟进**：重绘深色像素立绘/小宠（注意暗底发光层次，不要灰蒙），升级 `wall` 质感。 |

### 附加色板 Token 参考（`frame` / `trim` / `pattern`）
- `winter-whale`: frame(`outer:#6d83c6, mid:#a5b7e5, inner:#f3f5fc, dot:#869ce0, star:#e8b954`) / trim(`line:#8ea2d8, bow:#758fd0, bowHi:#b4c5f2, pearl:#fffdf7, star:#e8b954`)
- `night-whale`: frame(`outer:#4b73b5, mid:#2f4e84, inner:#111a2d, dot:#74a8f2, star:#f0c56e`) / trim(`line:#4d73b2, bow:#5984cc, bowHi:#90b9f7, pearl:#e7f1ff, star:#f0c56e`)
- `sakura-cat`: frame(`outer:#d67e9d, mid:#f2b8cd, inner:#fef6f9, dot:#e993b2, star:#f2c36b`) / trim(`line:#e398b3, bow:#d9698f, bowHi:#f8c3d6, pearl:#fffafd, star:#f2c36b`)
- `matcha-study`: frame(`outer:#5aa987, mid:#a8dac2, inner:#f4faf6, dot:#73be9e, star:#e8b954`) / trim(`line:#74bc9d, bow:#4a9e7b, bowHi:#9ad8bc, pearl:#fffdf7, star:#e8b954`)
- `amber-cafe`: frame(`outer:#a8693d, mid:#63412b, inner:#171415, dot:#d98a4e, star:#f4c675`) / trim(`line:#9c6239, bow:#c97a40, bowHi:#f0b17c, pearl:#ffe8d0, star:#f4c675`)

---

## 四、本地落盘路径、主题 JSON 契约与打包流水线

### 4.1 工作区关键路径
- **可编辑 UI 根目录**：`D:\AgentChat-LocalBots\agentchat-app\platform-ui\`
- **原始 UI 备份目录**：`D:\AgentChat-LocalBots\agentchat-app\platform-ui\_backup_before_airy_20261127\`（原版 `index.html`、`style.css`、`space.css`、`bot-inspector.css`）
- **像素边框/花边/小宠目录**：`D:\AgentChat-LocalBots\agentchat-app\platform-ui\themes\pixel\`
- **插画/侧栏舞台原图目录**：`D:\AgentChat-LocalBots\agentchat-app\platform-ui\themes\art\`
- **独立导出市场 JSON 目录**：`D:\AgentChat-LocalBots\agentchat-app\platform-ui\themes\market\`
- **主题注册表**：`D:\AgentChat-LocalBots\agentchat-app\platform-ui\themes\pixel-themes.json`
- **自动化打包脚本**：`D:\AgentChat-LocalBots\agentchat-app\platform-ui\themes\build-pixel-themes.mjs`
- **本地实时预览地址**：`http://127.0.0.1:3399/airy-preview.html`
- **备注**：用户桌面端运行目录 `C:\Users\Administrator\AppData\Local\Programs\agent-chat` 与 `127.0.0.1:3320` 未改动；3D 小悠模型 V4 已保留在 `D:\Xiaoyou_Kenshouen_EEVEE\vrm_kenshouen\v4\xiaoyou_vrm_kenshouen_v4.blend`。

### 4.2 一键打包命令与市场主题 JSON 契约
AgentChat 原生主题导入格式（已兼容 `app.js` 的 `applyTheme()`）：
```json
{
  "name": "樱茶猫窝 · 小柚茶会",
  "mode": "light",
  "accent": "#d9698f",
  "note": "主题说明...",
  "vars": {
    "--accent": "#d9698f",
    "--line": "#efc8d7"
  },
  "css": ":root[data-theme=\"light\"]{...}"
}
```
运行下方打包命令即可将 `themes\pixel\` 与 `themes\art\` 内资源自动内联 Base64 并输出 5 个 `.json` 文件到 `themes\market\`（可直接在桌面版 AgentChat 的主题导入中使用，无需改动客户端本体）：
```powershell
& "D:\AgentChat-LocalBots\runtime\node.exe" "D:\AgentChat-LocalBots\agentchat-app\platform-ui\themes\build-pixel-themes.mjs"
```

### 4.3 后续工程小优化备忘（替换 GPT 素材时可一并处理）
1. **接入优先级**：当前 `build-pixel-themes.mjs` 默认调用代码函数 `makeFrameSvg` / `makeTrimSvg` / `makePetSvg` / `makeStageSvg`。GPT 画出高精细 PNG/WebP/SVG 后，建议将文件名按 `stage-<id>.png`、`pet-<id>.png`、`frame-<id>.png`、`trim-<id>.png` 存入 `themes\pixel\` 或 `themes\art\`，并让脚本优先读取本地手绘文件再回退程序生成。
2. **设置卡片预览裁切优化**：`ui-airy.js` 中 `#airy-wp-presets` 渲染 `winter-whale` 缩略图时，可设为 `right bottom / cover` 并下调上方纯色渐变遮罩覆盖比例，让「雪绒鲸帽」安睡人物在缩略图卡片中完整露脸。

---

## 五、推荐协作节奏（给用户的落地工作流）

1. **Step 1 — 单点对齐基准（以 `sakura-cat` 试跑）**：把「当前桌面端截图 + 本文档」发给 GPT，先让它完成 `sakura-cat` 一套的 `3:2` 右下角插画 + `stage-sakura-cat` 透明像素小人 + `pet-sakura-cat` 趴边猫 + `frame/trim`。先验证与 `winter-whale` 在同一套 Airy 界面下气质是否融洽。
2. **Step 2 — 批量补齐系列**：风格锁定后，让 GPT 按同样笔触与像素网格规范补齐 `matcha-study`、`amber-cafe`，并按需精修 `winter-whale`/`night-whale` 的边框与花边小件。
3. **Step 3 — 替换与验证**：把产出的图片落盘到 `themes\art\` 与 `themes\pixel\`，更新 `build-pixel-themes.mjs` 读取手绘资源并跑一遍打包命令，打开 `http://127.0.0.1:3399/airy-preview.html` 验收，满意后再将 `themes\market\*.json` 导入桌面端。

---

## 六、可直接复制发给 GPT 的开场 Prompt

> 使用方式：在 ChatGPT 中**附上两份材料**——① 你当前正在用的「雪绒鲸帽」桌面截图；② 本文件 `GPT_HANDOFF.md`，然后复制发送下方提示词：

```markdown
你现在担任这套 AgentChat 桌面 UI 主题系列的主美与像素/插画制作，我们的分工是我和前端已经把整个 Airy 空气感排版、响应式、边框/花边/角标 CSS 槽位、以及一键打包 JSON 脚本全部做好了，**你不需要改任何 HTML/CSS 布局**，只需要严格遵循交接文档《GPT_HANDOFF.md》里的规格与色板，帮我把图片美术质感拉满。

我已经随消息附上了：
1. 我当前最喜欢的桌面主题截图（作为全系列的画风质感锚点）
2. 完整交接文档 `GPT_HANDOFF.md`（含 6 个 CSS 槽位的精确尺寸、透明度、安全留白区与 5 套主题 Hex 色表）

我们的推进方式是分步进行，先不做全量，请先和我确认并完成第 1 步试跑：
1. 先用 5 句话总结你从截图和交接文档里读到的统一画风要点（包括 3:2 插画的右下角聚光构图与左上 40% 留白规则，以及像素小件的低饱和深色描边规则）。
2. 为 **「sakura-cat（樱茶猫窝 · 小柚茶会）」** 优先绘制并交付首批 3 件核心素材：
   - `--px-wall`：1536×1024（3:2），浅粉草莓牛奶卧室，粉毛红蓝异瞳（左粉 `#d94f7a`、右蓝 `#4e94ea`）绒毛猫耳少女抱玩偶安睡，主体集中在右下 58%×58% 且右下留 6–8% 边距，**左上 40% 必须平滑过渡到 `#fdf6f9` 纯净浅雾粉底色**；
   - `--px-stage`：292×108（按 146×54 倍率像素网格对齐），**严格透明底真像素图**：左侧一杯草莓牛奶茶配马卡龙小碟，右侧站立可爱的 Q 版像素猫耳异瞳小柚；
   - `--px-pet`：68×48（按 34×24 像素网格），**严格透明底**：朝左趴在栏边打盹的樱花小猫，禁止纯黑 `#000` 描边。
3. 所有像素小件请确保输出真正清晰无糊边的像素颗粒感（如无法直接导出完美透明底，请明确告知需要抠图的纯色背景色值，不要糊弄）。

准备好了就开始第 1 步吧！
```
