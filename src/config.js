// 配置管理：data/config.json，UI 可写。所有字段都有默认值。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { PERSONAS } from './personas.js';
import { sliderToTier } from './tier-slider.js';   // 零依赖模块，避免循环依赖

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const ROOT = path.resolve(__dirname, '..');
// 实例号：多开时由 QQ_AGENT_PROFILE 指定（如 "2"），单实例为空串。
// 控制台端口 / instance.lock 都按它区分，见 01-multi-instance 插件。
export const PROFILE_ID = String(process.env.QQ_AGENT_PROFILE || '').trim();
// 测试/便携场景可重定向数据目录
export const DATA_DIR = process.env.QQ_AGENT_DATA_DIR || path.join(ROOT, 'data');
export const CONFIG_FILE = path.join(DATA_DIR, 'config.json');

export const DEFAULT_CONFIG = {
  // OpenAI 兼容 API（必填才能跑）
  api: {
    // 出厂留空：这是作者本机的网关地址，对其他人毫无意义，
    // 留空能让「就绪度体检」正确提示"还没填 Base URL"。
    baseUrl: '',                             // 例如 https://api.deepseek.com/v1 或自建网关
    apiKey: '',
    model: '',                              // UI 里选择/填写
    provider: '',                           // 当前模型所属提供商（多提供商目录的选中项）
    vision: true,                           // 模型是否支持图片输入（关掉则移除看图工具）
    // VISION-PROXY（2026-10-24）：本机聊天模型（qwen3.8-9b，18085）没有 mmproj，
    // 实测收到 image_url 直接 HTTP 500 "image input is not supported"。
    // 也就是说「看图工具」把图塞给聊天模型这条路是死的 —— 三姐妹一直看不见图。
    // 配了这个地址（本地 VL 服务，例如 http://127.0.0.1:18086/v1）之后，
    // get_message_images 会先用 VL 把图转成文字描述，再把文字交给聊天模型。
    visionProxyUrl: '',
    visionProxyModel: 'vl',
    visionProxyTimeoutMs: 60000,
    temperature: 0.8,
    maxTokens: 384,                       // SPEED-TONE: 给生成上闸（实测 40.5s → 10.5s）
    // CONTENT-POLICY: 内容审核（百炼 data_inspection_failed）降级。
    // fallbackProviderId 指向 providers 里的备用通道；留空 = 只标记不换道。
    contentInspection: {
      enabled: true,
      fallbackProviderId: '',
      fallbackModel: '',
      // preferFallbackForR18（2026-09-15 语义已拆开，见 verify-r18-channel.mjs）：
      //   true  = R18 会话**主动**走备用通道（躲审核，但备用模型往往语气更平）
      //   false = R18 走主模型（语气最好）；**被拒/被 400 拦时才临时切备用**兜底
      // ⚠️ 无论哪个值，R18 会话都会带 __r18 —— 那是 llm.js 里"硬拒答换通道 / 角色内推拒补一次 / 预算重试"
      //    三道保护的唯一开关。旧实现把它绑在这个开关上：设 false 会连保护一起关掉，拒答反而更多。
      preferFallbackForR18: true
    },
    reasoningEffort: '',        // DEEPSEEK-FLASH: 'none' = 关推理（仅 DeepSeek 端点会发；实测省 62% 输出）
    topP: 0.9,                            // SPEED-TONE: 收长尾，压复读与助手腔
    presencePenalty: 0.4,                 // SPEED-TONE: 抑制复读
    frequencyPenalty: 0.3,                // SPEED-TONE: 抑制机械句式
    maxRounds: 12,                          // 单次运行的最多工具轮数
    timeoutMs: 180000,
    // 整轮（一次 wake 的全过程）硬上限。单次请求另有 timeoutMs 兜底，
    // 但这个管"整轮一共最多花多久"，防重试叠加把会话挂成 running 十几分钟。
    runTimeoutMs: 150000,
    // ── 02-reply-safety ──────────────────────────────────────────────
    // 正文成稿裁判：模型整轮没调工具、把话写进正文时，用小提示词判一次"这是成品还是内心话"。
    // 只在协议失败时才会跑（约 250 输入 / 20 输出 token）。false = 整块关掉。
    textOnlyJudge: true,
    textOnlyJudgeTokens: 1200,   // 裁判输出上限（本地"思考型"模型要给够，否则正文为空）
    textOnlyJudgeLocal: false,   // 本地端点默认跳过裁判（小模型当裁判不可靠）；自测时置 true
    // 本地小模型分档预算（仅 baseUrl 是本机 + model 恰好是 qwen3.5-4b 时生效）
    localReplyTrial: {
      enabled: false,
      autoFinish: false,
      complexTokens: 3072,
      maxTokens: 4096
    },
    // true = 提示词末尾追加"必须 send_message 或安静结束"的硬要求
    replyReminder: false,
    // 成本核算（仅本地估算展示，不参与任何请求）
    priceInputPerM: 0,      // 输入单价（元 / 百万 token）—— 兜底默认值
    priceOutputPerM: 0,     // 输出单价
    priceCachedPerM: 0,     // 输入且命中缓存的单价；留 0 时按 priceInputPerM 计
    useOfficialPrice: true, // true = 优先用内置官方价格表（按模型 id 匹配）
    // 远程价格表 URL（可选）：指向一个自托管的 JSON（格式见 scripts/export-prices.mjs 产物）。
    // 启动时拉取一次，之后每 24 小时自动刷新（失败过 3 小时重试）；
    // 拉取全程异步、失败不清表 —— 对正常使用零影响。
    // 远程条目按模型 id 覆盖内置表，内置表其余条目仍是兜底。
    priceRemoteUrl: '',
    // 按模型单独设定的价格：{ [模型 id]: { in, out, cached } }
    // 优先级最高 —— 一旦这里有记录，就不再用内置官方表，也不受全局默认单价影响。
    // 改动只存在这里，不会回写内置价格表（src/model-prices.js）。
    modelPrices: {},
    // ── 工具白名单 ───────────────────────────────────────────────────
    // 勾选的工具才会给模型。**空数组 = 全部开放**（默认，行为不变）。
    // 非空时：orchestrator 只把这几个工具发给模型，模型硬调别的会被 executeTool 挡成"未知工具"。
    // 改这个键时，角色卡的「可用工具」区会自动同步（见 app.js 的 /api/config POST）。
    tools: []
  },
  // 多提供商模型目录（设置页手动维护）
  providers: [],
  // 多提供商模型目录（设置页手动维护）
  providers: [],
  dshProviderKeys: {},   // providerId -> 真实 API Key（providers[] 里不再存明文 Key）
  providersSourceYaml: '',
  providersImported: true,
  // 联网搜索（默认 Bing 网页解析，无需 key；可选 DeepSeek/智谱/博查/百度/秘塔）
  webSearch: {
    enabled: true,
    searchUrl: 'https://cn.bing.com/search',
    maxResults: 6,
    // 可选：'bing' | 'deepseek' | 'zhipu' | 'bocha' | 'baidu' | 'metaso'
    provider: 'bing',
    deepseek: {
      apiKey: '',                     // 留空时回退环境变量 DEEPSEEK_API_KEY
      baseUrl: 'https://api.deepseek.com/responses',
      model: 'deepseek-v4-flash',     // Responses API 模型名：deepseek-v4-flash / deepseek-v4-pro
      timeoutMs: 60000
    },
    zhipu: {
      apiKey: '',                     // 留空时回退环境变量 ZHIPU_API_KEY
      baseUrl: 'https://open.bigmodel.cn/api/paas/v4/web_search',
      engine: 'search_std',           // search_std(¥0.01) | search_pro(¥0.03) | search_pro_sogou | search_pro_quark
      count: 10,
      timeoutMs: 20000
    },
    bocha: {
      apiKey: '',                     // 留空时回退环境变量 BOCHA_API_KEY
      baseUrl: 'https://api.bochaai.com/v1/web-search',
      count: 10,
      timeoutMs: 20000
    },
    baidu: {
      apiKey: '',                     // 留空时回退环境变量 BAIDU_SEARCH_API_KEY
      baseUrl: 'https://qianfan.baidubce.com/v2/ai_search/web_search',
      count: 6,
      timeoutMs: 20000
    },
    metaso: {
      apiKey: '',                     // 留空时回退环境变量 METASO_API_KEY（无 key 也尝试官方免费额度）
      baseUrl: 'https://metaso.cn/api/open/v1/search',
      count: 6,
      timeoutMs: 20000
    },
    // 自定义搜索提供商列表（设置页可像添加模型提供商一样自行添加，可多个）。
    // 每项：{ id, name, type, baseUrl, apiKey, model, count, timeoutMs }
    // type: 'openai' = POST JSON 搜索接口；'bing' = GET 页面并按 b_algo 解析
    // 在「搜索提供方」下拉框里以 custom:<id> 的形式出现
    providers: [],
    // 自定义搜索服务（旧的单槽位，保留以兼容；新添加的建议用上面的 providers 数组）
    custom: {
      name: '',                       // 展示名，如"我的 SearXNG"
      type: 'openai',                 // 'openai' = OpenAI 风格的 JSON 搜索 API；'bing' = 抓 HTML 解析 b_algo
      baseUrl: '',                    // openai: 搜索端点；bing: 搜索页地址
      apiKey: '',                     // openai 类型需要（可选，视服务而定）
      model: '',                      // openai 类型可选： Responses API 风格的模型名
      count: 6,
      timeoutMs: 20000
    }
  },
  // 安全例外（默认全部关闭）
  security: {
    allowPrivateImageHosts: false,          // 本地图床例外（仅自建/测试用）
    // PORT-WIRE:config-security —— 浏览锁定 / 发网图（来自 03-image-browse 补丁）。
    // browseLock 默认 **关**：装上先不改变任何行为，想收窄机器人能上的站点再开。
    browseLock: {
      enabled: false,                       // true + domains 非空才生效
      domains: [],                          // 允许的域名，例如 ["example.com","wiki.gg"]（含子域）
      includeSubdomains: true,
      siteSearchUrl: ''                     // 站内搜索模板，如 "https://example.com/search?q={query}"
    },
    imageSend: { enabled: true, requirePreview: true, maxPerRun: 3, maxPreviewsPerRun: 5, maxBytesMB: 5 },
    // WIRE:10-reverse-image:config-flag —— 以图反查（identify_image 工具）开关；false = 移除该工具
    reverseImage: { enabled: true }
  },
  // OneBot v11（可选 · QQ 外接）。只用标准 OneBot 协议，不绑定任何具体网关实现：
  // 谁家的网关都行（NapCat / LLOneBot / Lagrange …），填地址和令牌即可。
  onebot: {
    accountUin: '',           // ACCOUNT-PIN: 本实例只服务这个 QQ 号；空 = 不钉
    wsUrl: 'ws://127.0.0.1:3001',
    httpUrl: 'http://127.0.0.1:3000',
    accessToken: '',           // WebSocket 令牌
    httpAccessToken: ''        // HTTP API 令牌（可与 WS 不同；留空沿用 accessToken）
  },
  // 人设与行为
  persona: {
    botName: '小鲸鱼',
    selfNickname: '',                       // 在群里的展示名（留空用 QQ 昵称）
    roleText: PERSONAS.xiaojingyu.text,     // 默认人设：原版"小鲸鱼"角色卡（适配版）
    participation: 'medium',                // low | medium | high —— 参与度参考
    customRules: '',                        // 追加自定义规则（可选）

    // ── 11-prompt-role-sync ──────────────────────────────────────────
    // true = 用精简版系统规则（buildCleanedSystemRules）替换默认那一大坨。
    // 对本地小模型（4B 级）收益最大：系统提示短一截，指令遵循率明显上升。
    compactSystemPrompt: false,
    // compactSystemPrompt 打开时的**系统提示字符硬预算**。超了就按阶梯降级：
    // 先关 hardProtocol，再关 few-shot，最后截管理员附加规则。4B 建议 2000 以内。
    systemPromptBudget: 2800,
    // 精简版的 few-shot 语气参考（学味不抄原句）。留空 = 用模块内置默认列表。
    fewShot: [],
    // REGISTER-SPLIT：群聊 / 私聊各自的语气语料（2026-09-15 Nono：「让群聊和私聊独立开来」）。
    // 两列都留空 = 退回上面的通用 fewShot（老配置照旧能跑）。群聊文档短冲、私聊可以黏。
    fewShotGroup: [],
    fewShotPrivate: [],
    // NSFW-GATE：成人向对话闸门（r18-toggle.mjs 写的就是这四个键；面板 → 人设 里也能改）
    nsfw: false,                            // 是否放行成人向内容（默认关 = 回避）
    nsfwScope: 'private',                   // private（仅私聊，默认）| all（私聊+群聊）
    touchReaction: true,                    // 对方发来动作时，是否用身体反应/表情回应
    touchDepth: 'light'                     // light（含蓄，默认）| deep（可写身体反应细节）
  },
  // 用户自定义人设库（保存在配置里，可在设置页添加/选择）
  customPersonas: [],
  // 接入白名单
  allow: { groups: [], private: [] },
  deny: { groups: [], private: [] },
  allowAllWhenEmpty: false,
  // 运行节奏
  // SELF-TALK-GUARD: 自言自语闸（只作用于"随机命中"那一档）
  selfTalk: {
    interjectCooldownMs: 180000,   // 没人搭理时，两次主动插话至少隔 3 分钟
    maxSelfStreak: 2               // 她连发到这个条数还没人接 → 必须有人搭话才准再开口
  },
  wakeDelayMs: 800,        // 空闲时收到消息到发起运行的防抖窗口（等连发聚成一批）
  // ── 12-burst-wake ────────────────────────────────────────────────
  // 连发合并：同一会话里消息一条接一条时，把窗口拉长到 burstSettleMs（等这串话说完），
  // 但整串最多只等到 burstMaxWaitMs（防刷屏把机器人憋死）。任一为 0 = 关闭，退回固定 wakeDelayMs。
  // 实测（6300 条真实入站消息）：settle=15s → 少跑 33% 的运行，平均晚回 +4.7s。
  burstSettleMs: 15000,
  burstMaxWaitMs: 30000,
  drainDelayMs: 500,       // 一次运行结束后发现还有未读，到下一次运行的间隔
  maxConcurrentRuns: 2,     // 全局同时进行的 agent 运行数
  // 发送保护
  send: {
    minGapMs: 1000,         // 相邻两条消息最小间隔
    maxGapMs: 3000,         // 最大间隔
    byLengthMs: 20,         // 按字数附加的间隔（毫秒/字）
    maxPerMinute: 5,
    maxPerHour: 500,
    // RATE-PACING（2026-09-15）：限流窗口按**账号**算（QQ 的"每分钟 5 条"是账号级）。
    // rateWindowMs：窗口长度（测试可调小）；rateRetryMs：被 QQ 限流后重试前等多久。
    rateWindowMs: 60000,
    rateRetryMs: 13000,
    // CONTEXT-GATE（2026-09-15）：发言前"联系上下文"检查。见 src/context-gate.js + docs/CONTEXT-GATE-AUDIT.md
    //   mode: off（不判）| flag（只记日志+纠正，照发；默认）| hold（拦下这轮，让它重说）
    contextGate: {
      mode: 'flag',
      windowMessages: 12,       // 跟最近多少条比"接不接得上"
      staleQuoteDistance: 20,   // 引用的消息距最新超过多少条算"翻篇"
      minCheckChars: 7,         // 短于这个长度免检（语气词/单字回应）
      minOverlap: 1,            // 至少几个 bigram 交集算接上
      shortBurstLimit: 4,       // 连续多少条免检短句后开始提醒
      correctionCooldownMs: 120000
    },
    hardSplitAt: 4000,      // QQ 硬限制切分（0 = 不限制）
    // REPLY-SHAPE：一次回复几条 / 每条多少字（面板「发送保护」里可调；0 = 不限）
    reply: {
      maxBubbles: 3,        // 一次最多几条气泡
      minChars: 4,          // 单条最少几个字（更短的相邻气泡会并起来）
      maxChars: 60,         // 单条最多几个字（超了按标点切）
      maxTotalChars: 0,     // 一次总字数上限（0 = 不限）
      mergeShort: true,     // 太短的气泡并进上一条
      // QUOTE-REPLY：模型没给 replyToMessageId 时，自动引用"它正在回的那条"。
      // true（默认）= 回复别人一律带引用，群里一眼看得出在回哪句；
      // 主动找聊 / 冷场开话题没有可引用的消息，那种情况本来也不会引用。
      alwaysQuote: true
    }
  },
  // 主动开话题（可选）
  proactive: {
    enabled: false,
    checkIntervalMinMs: 1800000,
    checkIntervalMaxMs: 5400000,
    idleThresholdMs: 1800000,   // 群里静默多久才算"冷场"
    probability: 0.25
  },
  // 表情包
  sticker: {
    enabled: true,
    promptMaxStickers: 10,
    collectEnabled: true,
    maxCollectPerHour: 10,
    // 发表情包的积极程度（0=不鼓励 1=偶尔 2=较积极 3=很积极）。
    // 这是在提示词层面引导模型"更愿意用表情回应"，不是强制每次都发 ——
    // 强制会显得机械，引导才能让它在合适的时候自然用上。
    encourage: 1
  },
  // 存储
  store: {
    // 单群 JSON 最大保留条数。**0 = 不限制**。
    // 用户明确要求取消上限（原为 2000）。配套措施：
    //   - 前端存档页已分页（首屏 500 条、滚动追加 200 条），不会因数据多而卡
    //   - store 的 #trim 在 maxPerChat<=0 时直接跳过
    // 注意：单群文件会随时间增长，磁盘占用请自行留意。
    // CHATLOG-CAP（2026-09-15）：本地聊天记录上限。**0 = 不限**（原行为，会把目录撑爆：
    // 实测桐子那个大群已到 8.12 MB / 26847 条）。取值依据：
    //   · maxMessagesPerChat 3000 —— 一次上下文最多 80 条、名字索引扫 400 条、引用查证扫 200 条、
    //     记忆巩固每 10 分钟一次。3000 条 ≈ 繁忙大群 1~2 天 / 普通群 1~2 周，够"翻旧账"和纠错。
    //   · maxBytesPerChat 6 MB —— 条数闸管不住"单条巨型消息"（长文粘贴），所以再加体积闸；
    //     单条另有 2000 字硬顶（store.js clampText）。
    maxMessagesPerChat: 3000,
    maxBytesPerChat: 6 * 1024 * 1024,
    // ── 上下文读取档位（决定本次唤醒读多少条历史）──
    // 档位是"累积生效"的：选 4 档时 1/2/3 档也都生效，按 4→3→2→1 顺序检查，
    // 第一个命中的决定读取条数。这个设置替代了原来的 pastStateLimit 固定值。
    contextTier: 4,             // 1=仅艾特 2=+关键词 3=+随机 4=全读
    atCount: 20,                // 档1：机器人被艾特时读 w 条
    keywordCount: 15,           // 档2：命中关键词时读 x 条
    keywords: [],               // 档2 的关键词表
    randomPercent: 10,          // 档3：y% 概率
    randomCount: 8,             // 档3：命中时读 z 条
    allCount: 80,               // 档4：读全部（上限）
    historyCompression: {
      mode: 'normal',            // off | normal | aggressive
      keepRecent: 12,            // 最近消息保留原文
      minMessages: 24,            // 更短历史不压缩
      maxSummaryChars: 1200
    },
    // ── 响应档位的作用范围 ──
    unifiedTier: true,          // true = 上方滑条对所有会话生效；false = 可按群单独设置
    groupSliderPos: {},         // { [群号]: 0~100 } 仅 unifiedTier=false 时生效；未设置的群/私聊跟随全局滑条
    privateSliderPos: {},       // PRIVATE-TIER-PATCH: { [QQ号]: 0~100 } 仅 unifiedTier=false 时生效；私聊单独档位，未设置则跟随全局滑条
    keepSessionFiles: 0         // 保留最近多少个会话记录文件；**0 = 不限制**（原为 300）
  },
  // 屏蔽名单：{ [群号]: [QQ号, ...] }
  // 被屏蔽群员的消息在入口处直接丢弃——不存档、不触发会话、不作为提示词背景。
  // 机器人自己的消息不受影响。仅群聊有意义（私聊要屏蔽请直接用白名单/黑名单）。
  blocklist: {},
  // ── 家庭群白名单（2026-09-23 家庭群系统）────────────────────────────────
  // 群号数组。命中的群 = 家庭群（定死只有用户跟自己的 bot）：
  //   · 互聊刹车全豁免（她们俩聊多久都行——家里的互聊正是生活气息）
  //   · 静默预筛/话题翻篇闸豁免（碎碎念该接就接）
  //   · 提示词注入【家庭群·这里是家】分寸段（客厅不是广场，日常琐事随便聊）
  // 注意：nsfw 群闸**照旧**——R18 仍只在私聊展开（R18 交接文档红线：群聊坚决不能）。
  familyGroups: [],
  // ── 本地 Jev（0.8B 判断器，自沫铃整合版移植 2026-09-22）────────────────
  // llama-server + models/Qwen3.5-0.8B-Q6_K.gguf 只吐标签答案不生成正文。
  // 任何失败都会让调用方回退旧逻辑（词表/死计时），关掉 = 完全回旧行为。
  localJev: {
    enabled: false,            // 总开关（默认关：文件在但不起服务）
    exePath: 'runtime/llama/llama-server.exe',
    modelPath: 'models/Qwen3.5-0.8B-Q6_K.gguf',
    modelId: 'qwen3.5-0.8b',
    port: 18080,
    ctxSize: 4096,
    maxTokens: 16,
    gpuLayers: 0,              // 0 = 纯 CPU；>0 = -ngl 层数（4060 8G 可试 99 全下）
    maxInflight: 2,
    maxQueue: 6,
    judgeTimeoutMs: 4000,
    minConfidence: 0.6,        // 概率闸：标签分布第一名不到此值 = 弃权
    minMargin: 1.0,            // 间隔闸：前二名对数间隔不到此值 = 弃权
    useGrammar: true,
    inputMaxChars: 160,
    // 闸门角色白名单（emotionGate = 词表未命中时补判情绪，喂 mood-chain）
    roles: ['emotionGate'],
    // CTX-GATE 上下文接续闸独立开关（2026-09-23 上下文修复波第二刀）：
    // 群聊随机档响应前问 0.8B「话题翻篇没」——翻篇且高置信 → 放弃这轮
    // （宁安静不接错话）。同 burstJudge 不进 roles（deepMerge 不补新角色的坑）。
    ctxGate: {
      enabled: false,          // 默认关；两机位验证后显式开
      minConfidence: 0.75,
      minMargin: 1.2
    },

    // REPLY-CHANCE-GATE 插嘴闸（2026-09-24 Jef 第四闸，沫铃 replyChanceGate 移植）：
    // 档 3 掷骰命中后再问 0.8B「值不值得插一句」+ 群活跃度自适应（刷屏少插/冷清多接）。
    // 弃权 = 回退掷骰子原结果（宁多说不误杀）。独立开关同上不进 roles。
    replyChance: {
      enabled: false,          // 默认关；两机位验证后显式开
      minConfidence: 0.6,
      minMargin: 1.0,
      timeoutMs: 3000
    },
    // 连发防抖「他说完了没」独立开关（不进 roles：老配置 roles 是显式数组，
    // deepMerge 不会补新角色，挂进去等于"勾了不生效"——原版踩过的静默失效）
    burstJudge: {
      enabled: false,          // 默认关，Nono 点头再开
      minConfidence: 0.8,
      minMargin: 1.0,
      timeoutMs: 2000
    },
    // emotionGate 的专用门槛（夸/损类天然低把握，比全局 0.6 更宽）
    emotionMinConfidence: 0.45,
    emotionMinMargin: 0.8
  },
  // ── 姊妹机窄写通道（互通波 2026-09-22，想法3 行13/15）──────────────────
  // peer-bridge 仍是只读红线；这三处是 Nono 点头的例外窄写：
  //   · ownerHealth：哥哥射精台账互通（同一个哥哥账本只有一份，双向通报）
  //   · sister：姊妹亲密值镜像（她们俩之间的关系，单机视角不完整）
  // 行7（群聊记录同步）走 peerBridge 配置层（chats 加群 + allowGroups），不在此块。
  peerSync: {
    enabled: true,
    ownerHealth: true,       // 行13
    sister: true,            // 行15
    peerDataDir: ''          // 留空 = 与 peer-bridge 同规则推同级目录
  },
  // ── 群内指令开关 ────────────────────────────────────────────────────────
  // 指令一律以 `#` 开头（见 prompt.js 的 commandRe）。这里只控制"这条指令认不认"：
  // 不认 = 该条消息按**普通聊天**走（关键词档/随机档该接就接，也可能整批不响应）。
  commands: {
    // `#查询 xxx` —— 群里任何人发的"去查资料"指令（必回 + 先查再答 + 查询轮精简角色卡）。
    // false = 关闭：不再强制响应、不再注入查询规则、不再切精简角色卡，等同"没这条指令"。
    query: {
      enable: true
    }
  },
  // 记忆自动整理：条数超阈值且距上次超过冷却时间时，在运行结束后后台合并/去重/删过时
  memory: {
    consolidateEnabled: true,
    consolidateMinIntervalMs: 21600000,  // 默认 6 小时
    // ── LONG-MEMORY：本地长记忆库的三层策展参数（零 token）────────────
    // core（管理员要求记住的 / 身份·关系·雷点）永不删；long 按分数衰减；short TTL 到期删。
    curatorEnabled: true,
    longHalfLifeDays: 30,     // long 层半衰期：这么久没被用到，权重减半
    longDropBelow: 0.15,      // long 层分数低于此值、且闲置够久 → 淘汰
    longIdleDropDays: 14,     // 闲置超过这么多天才允许淘汰（防"刚记下就被删"）
    shortTtlDays: 7,          // short 层存活天数
    maxPerMember: 12,         // 每人印象条数上限
    curatorEveryHours: 6,     // 定期策展间隔（小时）
    // ── 每周遗忘清扫（"不重要"的可操作定义）──────────────────────────
    // core（管理员要求记住的 / 身份·关系·雷点）永不参与；
    // 其余按「本周有没有被真的聊到」+ 分数 淘汰。
    forgetEveryDays: 7,       // 清扫周期
    weekMinHits: 1,           // 本周至少被"真的聊到"几次才留
    longKeepScore: 0.35,      // 本周没用过、但分数还在这之上 → 留
    graceDays: 14,            // 新记忆保护期
    maxContentChars: 160,     // 单条印象最大长度
    maxMembersPerChat: 300,   // 单群成员档案上限
    useChatModel: true,                   // true = 整理模型跟随聊天模型；false = 使用下方专用模型
    provider: '',                         // 专用模型所属提供商 id（useChatModel=false 时生效）
    model: ''                             // 专用模型 id（useChatModel=false 时生效）
  },
  // 传输层：Web（Agent Chat 自有平台）是主入口；QQ/OneBot 属于可选外接，
  // 默认关闭 —— 新装的人不该被强制拉一个第三方 QQ 网关。老配置里显式写了
  // qqEnabled: true 的照旧生效，历史与记忆一概不动。
  transport: {
    qqEnabled: false,
    webEnabled: true
  },
  // 桌面端/控制台
  server: {
    // 多开时用 QQ_AGENT_PORT 兜底错开控制台端口：
    // 即便 data-2/config.json 丢了或写坏，实例2 也不会撞回 3210 抢实例1 的端口。
    port: Number(process.env.QQ_AGENT_PORT) || 3210,
    token: '',                // 留空 = 只监听 127.0.0.1
    autoStart: false,         // 开机自启（仅 Electron 桌面端生效）
    closeToTray: true         // 点关闭 = 最小化到托盘
  },
  ui: {
    // 主题：'whale'（深海蓝鲸，默认）| 'dark' | 'light' | 'system'（跟随系统偏好）
    //      | '?' | 'kotone' | 'menthol'。
    // 前端以 localStorage 为准做到即时生效，这里只是跨设备/重装后保留用。
    // ⚠️ 这个默认值必须与 ui/app.js 的 THEME_DEFAULT、ui/index.html 内联脚本里的
    //    DEFAULT 三者一致 —— 启动时 init() 会"以后端配置为准"覆盖本地（L5988 附近），
    //    三处不一致的结果就是：本地选好的主题被后端默认值顶掉，看起来像"换了没生效"。
    //    WHALE-THEME（2026-09-22）就是踩了这个：改完前端首屏仍是 dark。
    theme: 'whale',
    showVision: true,         // 模型目录显示图片输入能力徽标
    refreshMs: 15000,         // 界面轮询间隔
    // 动效：'auto'（默认，尊重系统的「减少动态效果」）| 'always'（越过它）。
    // 前端据此决定 <html data-motion> 与 localStorage('qqa-motion')：
    //   'always' → 雨幕照下、整站动画按设计稿原样跑（见 ui/app.js 的 applyMotion
    //              与 ui/style.css 末尾那条 reduced-motion 兜底的豁免收口）。
    // 为什么要有这个开关：系统级"动画效果"关掉时 Chromium 报
    //   prefers-reduced-motion: reduce，雨幕连画布都不建，整站静得像没做动效。
    // ⚠️ 默认值必须与 ui/app.js 的 getMotionPref()（回退 'auto'）一致。
    motion: 'auto',
    // 渲染后端（2026-09-23）：false = 默认，禁用硬件加速（老驱动黑屏的稳妥选择），
    // 但 electron/main.js 会显式放行软件 WebGL，雨幕仍走 GPU 实例化路径（SwiftShader）；
    // true = 不禁用加速，真 GPU 上场（本机 RTX 4060，收益再高一个量级）。
    // ⚠️ 只有**重启 App** 才生效（这是启动期的 Chromium 开关，改配置热更不了）。
    // 环境变量 QQ_AGENT_HW_ACCEL=1/0 可临时覆盖，优先级更高。
    hwAccel: false
  },
  // ── 插件 ────────────────────────────────────────────────────────────────
  // 插件 = plugins/<id>/ 一个目录（package.json + 入口 js），详见 src/plugins/runtime.js。
  // enable=false 关掉整个插件子系统；disabled=[id] 单独停用某个插件。
  plugins: {
    dir: 'plugins',           // 插件根目录（相对项目根；绝对路径也可以）
    enable: true,
    disabled: [],
    only: null,               // 数组时只加载列出的插件（临时缩范围用），null = 不过滤
    // 「群内一键刷新群友记忆」插件设置（plugins/memory-refresh）
    memoryRefresh: {
      enable: true,
      commands: ['刷新记忆', '刷新群记忆', '整理记忆', '更新记忆', 'refresh memory'],
      requireAt: false,       // true = 必须 @机器人 才认命令
      perm: 'admin',          // admin = 群主/管理员/adminList；anyone = 群里任何人
      adminList: [],          // 额外授权的 QQ 号
      force: true,            // true = 零印象的活跃群友也一起新建印象
      coolDownMs: 60000,      // 同群冷却（毫秒），0 = 不冷却
      maxMembers: 0,          // 0 = 全体；>0 = 每次最多整理前 N 位
      replyStart: '收到，开始刷新本群记忆～整理完我再报数。',
      replyBusy: '本群正在整理中，稍等它跑完。',
      replyCooldown: '刚整理过，还需要等 {left} 秒才能再刷。',
      replyDenied: '',        // 留空 = 无权限时静默忽略
      replyFail: '整理失败了：{error}',
      replyDone: '记忆刷新完成：{note}',
      timeoutMs: 600000
    }
  },
};

function deepMerge(base, override) {
  if (override === null || override === undefined) return structuredClone(base);
  if (typeof base !== 'object' || base === null || Array.isArray(base)) return structuredClone(override);
  const out = Array.isArray(base) ? [...base] : { ...base };
  for (const [key, value] of Object.entries(override)) {
    // 整体替换约定：{ __replace__: X } → 该键直接用 X，不做递归合并。
    // 用于映射型字段（如 api.modelPrices）需要"删掉旧键"的场景 ——
    // 普通深合并传 {} 是删不掉已有键的。
    if (value && typeof value === 'object' && !Array.isArray(value) && '__replace__' in value) {
      out[key] = structuredClone(value.__replace__);
      continue;
    }
    if (value && typeof value === 'object' && !Array.isArray(value) && base[key] && typeof base[key] === 'object' && !Array.isArray(base[key])) {
      out[key] = deepMerge(base[key], value);
    } else if (value !== undefined) {
      out[key] = structuredClone(value);
    }
  }
  return out;
}

/**
 * 老配置迁移：2026-10-30 之前 OneBot 的配置存在 snowluma 键下（历史原因）。
 * 现在改用中性的 onebot 键，老配置里的地址和令牌要原样搬过来，
 * 否则升级的人一开 QQ 通道就连不上了。搬完不留 snowluma 键。
 */
function migrateLegacyConfig(parsed) {
  if (!parsed || typeof parsed !== 'object') return parsed;
  const legacy = parsed.snowluma;
  if (!legacy || typeof legacy !== 'object') return parsed;
  const next = { ...parsed };
  const ob = { ...(next.onebot || {}) };
  const carry = ['accountUin', 'wsUrl', 'httpUrl', 'accessToken', 'httpAccessToken'];
  for (const key of carry) {
    if (ob[key] === undefined || ob[key] === '') {
      if (legacy[key] !== undefined && legacy[key] !== '') ob[key] = legacy[key];
    }
  }
  next.onebot = ob;
  delete next.snowluma;
  return next;
}

export function loadConfig() {
  try {
    let text = fs.readFileSync(CONFIG_FILE, 'utf8');
    if (text.charCodeAt(0) === 0xFEFF) text = text.slice(1);
    const parsed = migrateLegacyConfig(JSON.parse(text));
    return deepMerge(DEFAULT_CONFIG, parsed);
  } catch {
    return structuredClone(DEFAULT_CONFIG);
  }
}

let currentConfig = null;
let saveTimers = new Map();

/** 取当前生效配置（未初始化时从磁盘读）。 */
export function getConfig() {
  if (!currentConfig) currentConfig = loadConfig();
  return currentConfig;
}

/** 更新并持久化配置（浅合并到当前值；patch 里传对象字段则整体替换该字段）。 */
export function updateConfig(patch) {
  currentConfig = deepMerge(getConfig(), patch);

  // ── 响应档位：以滑条位置为唯一真相，派生 tier 与随机概率 ──
  // 前端只负责上报滑条位置（contextSliderPos），档位和概率一律由这里换算。
  // 这样即使前端算错、或者有人直接调接口只传位置，配置也不会自相矛盾。
  const posRaw = currentConfig?.store?.contextSliderPos;
  if (posRaw !== undefined && posRaw !== null) {
    const { tier, randomPercent } = sliderToTier(posRaw);
    currentConfig.store.contextTier = tier;
    currentConfig.store.randomPercent = randomPercent;
  }

  fs.mkdirSync(DATA_DIR, { recursive: true });
  const tmp = `${CONFIG_FILE}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(currentConfig, null, 2), 'utf8');
  fs.renameSync(tmp, CONFIG_FILE);
  return currentConfig;
}

/** 内存态改动（不落盘）——用于运行期覆盖（如自测注入 mock）。 */
export function setRuntimeConfig(cfg) {
  currentConfig = cfg;
}

/**
 * 取某个会话实际生效的 store 档位配置。
 * unifiedTier 开启 → 全局 store 原样返回；
 * 关闭 → 群聊查 groupSliderPos，有单独设置就换算出该群的 tier/randomPercent，
 * 其余字段（各档读取条数、关键词表）沿用全局值。私聊永远跟随全局档位。
 */
export function storeConfigForChat(chatKey) {
  const store = getConfig().store || {};
  const [kind, id] = String(chatKey || '').split(':');
  if (!id) return store;
  // 平台私聊/群聊都必须在 unifiedTier 判断之前豁免：主人在别人电脑上也可能
  // 把全局滑条放在随机档，平台是他主动打开的一对一聊天，不能再掷一次骰子。
  // QQ 会话完全不受影响。群聊 key 可能带 `:_<频道>` 后缀，只看前缀就够。
  if ((kind === 'private' || kind === 'group') && id.startsWith('web_')) {
    return { ...store, contextTier: 4, randomPercent: 100 };
  }
  if (store.unifiedTier !== false) return store;
  // PRIVATE-TIER-PATCH: 群聊查 groupSliderPos、私聊查 privateSliderPos；都没设就跟随全局。
  const pos = kind === 'group' ? store.groupSliderPos?.[id]
    : (kind === 'private' ? store.privateSliderPos?.[id] : undefined);
  if (pos === undefined || pos === null) return store;
  const { tier, randomPercent } = sliderToTier(Number(pos));
  return { ...store, contextTier: tier, randomPercent };
}

/** 防抖保存：高频小改动合并写盘。 */
export function scheduleConfigSave() {
  clearTimeout(saveTimers.get('cfg'));
  saveTimers.set('cfg', setTimeout(() => {
    try {
      fs.mkdirSync(DATA_DIR, { recursive: true });
      const tmp = `${CONFIG_FILE}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(getConfig(), null, 2), 'utf8');
      fs.renameSync(tmp, CONFIG_FILE);
    } catch (error) {
      console.error('[config] 保存失败:', error);
    }
  }, 400));
}
