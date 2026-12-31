/* AgentChat 软件内交互式新手引导模块（onboarding-tour.js） */
(function () {
  'use strict';

  const STORAGE_KEY = 'agent-chat-onboarding-v2';
  const COLLAB_STORAGE_KEY = 'agent-chat-collab-onboarding-v2';
  const TRACK_STORAGE_KEY = 'agent-chat-onboarding-track';
  const TOUR_VERSION = '2.5.31-20261129-v2';
  const BUILD_TAG = '2.5.31-20261129-v2';
  const STYLE_ID = 'ac-onboarding-styles';
  const ROOT_ID = 'ac-onboarding-root';
  const MODAL_STACK = [];
  let modalHooksInstalled = false;
  let bodyChildObserver = null;
  let dialogOpenObserver = null;
  let overlayElObserver = null;

  const state = {
    active: false,
    tourKind: 'main', // 'main' | 'collab'
    track: readSavedTrack(), // 'general' | 'qqagent'
    stepIndex: 0,
    isReplay: false,
    rafId: 0,
    modalSyncRafId: 0,
    stepFadeTimer: 0,
    lastGeo: null,
    urlForceTrack: null,
    urlForcePending: false,
    initialized: false,
    autoTriggered: false,
    collabAutoTriggered: false,
    autoOpenedInspector: false,
    prevInspectorTab: '',
    observer: null,
    dialogObserver: null,
    saveClickedAt: 0,
    keyHandler: null,
    resizeHandler: null
  };

  function readSavedTrack() {
    try {
      const val = localStorage.getItem(TRACK_STORAGE_KEY);
      return val === 'qqagent' ? 'qqagent' : 'general';
    } catch {
      return 'general';
    }
  }

  function saveTrack(track) {
    state.track = track === 'qqagent' ? 'qqagent' : 'general';
    try {
      localStorage.setItem(TRACK_STORAGE_KEY, state.track);
    } catch {}
  }

  function isHomeReady() {
    const home = document.getElementById('home');
    const auth = document.getElementById('auth');
    if (!home || home.classList.contains('hidden')) return false;
    if (auth && !auth.classList.contains('hidden')) return false;
    const cs = window.getComputedStyle(home);
    return cs.display !== 'none' && cs.visibility !== 'hidden';
  }

  function isCollabReady() {
    if (!isHomeReady()) return false;
    const sec = document.getElementById('workspace-collab');
    if (!sec || sec.classList.contains('hidden')) return false;
    const cs = window.getComputedStyle(sec);
    return cs.display !== 'none' && cs.visibility !== 'hidden';
  }

  function isDialogOpen(id) {
    const dlg = document.getElementById(id);
    return Boolean(dlg && dlg.hasAttribute('open'));
  }

  function getStorageKey(kind) {
    return kind === 'collab' ? COLLAB_STORAGE_KEY : STORAGE_KEY;
  }

  function readStorage(kind) {
    try {
      const raw = localStorage.getItem(getStorageKey(kind));
      if (!raw) return null;
      return JSON.parse(raw);
    } catch {
      return null;
    }
  }

  function writeStorage(kind, status) {
    try {
      localStorage.setItem(getStorageKey(kind), JSON.stringify({
        status,
        version: TOUR_VERSION,
        track: state.track,
        updatedAt: Date.now()
      }));
    } catch {}
  }

  function isDone(kind) {
    const data = readStorage(kind || 'main');
    if (!data || data.version !== TOUR_VERSION) return false;
    return Boolean(data.status === 'completed' || data.status === 'skipped');
  }

  function reset(kind) {
    try {
      localStorage.removeItem(getStorageKey(kind || 'main'));
    } catch {}
  }

  function isElementVisible(el) {
    if (!el || !el.isConnected) return false;
    if (el.classList.contains('hidden') || el.hidden) return false;
    const style = window.getComputedStyle(el);
    if (style.display === 'none' || style.visibility === 'hidden' || Number(style.opacity) === 0) {
      return false;
    }
    const rect = el.getBoundingClientRect();
    return rect.width > 4 && rect.height > 4;
  }

  function resolveTarget(step) {
    const selectors = [];
    if (step.target) selectors.push(step.target);
    if (Array.isArray(step.fallbackTargets)) selectors.push(...step.fallbackTargets);
    for (const sel of selectors) {
      const candidates = sel.split(',').map((s) => s.trim()).filter(Boolean);
      for (const c of candidates) {
        const el = document.querySelector(c);
        if (isElementVisible(el)) return el;
      }
    }
    return null;
  }

  // 版本一：通用模型接入（Ollama 本地 / OpenAI 兼容接口）
  const GENERAL_STEPS = [
    {
      id: 'welcome',
      target: null,
      showTrackPicker: true,
      title: '欢迎来到 Agent Chat · 选择你的模型接入教程',
      body: '本引导提供两套实操教程：你可以按下方切换「通用模型接入（Ollama / OpenAI 兼容）」或「QQAgent 模型接入专版」。打开新建 Bot 弹窗后，引导会自动跟随并浮在弹窗旁协助填写，不会消失。',
      checklist: [
        '版本一【通用模型接入】：适合 Ollama 本地模型、DeepSeek / OpenAI 兼容中转站',
        '版本二【QQAgent 模型专版】：重点教你一键导入本机 QQAgent 或手动对接 18085 / 百炼模型',
        '全程支持：打开弹窗不中断、模板一键复制、保存后首句测试'
      ],
      hint: '支持键盘 ← / → 切换步骤，按 Esc 暂停；左下角「？」或「更多 ▾ → 接入模型引导」可随时重开'
    },
    {
      id: 'open-bot-entry',
      target: '#open-settings-secondary',
      fallbackTargets: ['#open-settings', '.side-actions', '#tabs-overflow-btn'],
      interactive: true,
      title: '第 1 步：打开「添加 Bot」入口',
      body: '点击左侧「＋ 添加 Bot」（或头像旁「＋」）会弹出接入选项弹窗。你也可以直接点下方快捷按钮，弹窗打开后本引导会自动推进到下一步，不会消失。',
      checklist: [
        '只有模型 API 地址和 Key → 选「创建 API Bot」',
        '已有本机外部 Agent 程序 → 选「连接外部 Agent」'
      ],
      actionLabel: '点我打开「添加 Bot」弹窗',
      actionClick: '#open-settings-secondary',
      actionKeepAlive: true,
      hint: '点击「添加 Bot」后，引导会自动切换到弹窗内指引'
    },
    {
      id: 'choose-add-bot',
      target: '#add-bot-dialog button.primary',
      fallbackTargets: ['#add-bot-dialog', '#open-settings-secondary'],
      interactive: true,
      title: '第 2 步：选择「创建 API Bot」',
      body: '在弹出的「添加 Bot」窗口中，点击第一项蓝色按钮「创建 API Bot（填写模型 API，直接聊天）」，即可打开模型参数表单。',
      tips: '若刚才误关了「添加 Bot」弹窗，可点下方快捷按钮直接打开「新建 API Bot」表单。',
      actionLabel: '直接打开「新建 API Bot」表单',
      actionRun: () => {
        const addDlg = document.getElementById('add-bot-dialog');
        if (addDlg && addDlg.open) addDlg.close();
        if (typeof window.openApiBotCreate === 'function') {
          window.openApiBotCreate();
        } else {
          document.querySelector('#add-bot-dialog button.primary')?.click();
        }
      },
      actionKeepAlive: true,
      hint: '打开表单后引导会自动跳转到逐项填写说明'
    },
    {
      id: 'fill-model-params',
      target: '#apibot-form-url',
      fallbackTargets: ['#apibot-form-dialog', '#apibot-form-save', '#open-settings-secondary'],
      interactive: true,
      title: '第 3 步：在弹窗内逐项填写并点击「创建」',
      body: '请直接在左侧弹窗输入框里填写以下真实字段，引导卡片不会遮挡输入或保存按钮：',
      checklist: [
        '名字：随意填写（如「测试小助手」）',
        'API 类型：下拉保持「OpenAI 兼容」（value: openai）',
        'API 地址：本机 Ollama 填 http://127.0.0.1:11434/v1，云端填对应 /v1 地址',
        'API Key：Ollama 可填 ollama；OpenAI/DeepSeek 填你的 sk-... 密钥',
        '模型 & 上下文窗口：填模型名（如 qwen2.5:7b / deepseek-chat），上下文建议 32768',
        '填完点底部蓝色「创建」按钮保存，引导会自动推进到测试发送'
      ],
      copyExamples: [
        {
          label: '模板 A · 本机 Ollama 测试（免真实 Key）',
          text: 'API 类型：OpenAI 兼容\nAPI 地址：http://127.0.0.1:11434/v1\nAPI Key：ollama\n模型：qwen2.5:7b'
        },
        {
          label: '模板 B · OpenAI 兼容 API（如 DeepSeek）',
          text: 'API 类型：OpenAI 兼容\nAPI 地址：https://api.deepseek.com/v1\nAPI Key：你的_API_KEY\n模型：deepseek-chat'
        }
      ],
      tips: '排障：若保存或对话报连接失败，核对地址末尾是否带 /v1、Key 是否含空格，或本机 Ollama 是否已启动。',
      hint: '点弹窗底部「创建」保存成功后，将自动进入下一步测试对话'
    },
    {
      id: 'send-first-test',
      target: '#composer',
      fallbackTargets: ['footer.composer-area', '#text', '#conversations'],
      interactive: true,
      title: '第 4 步：发送首句测试消息并确认回复',
      body: '在左侧会话列表选中刚建好的 Bot，在底部输入框发送一条测试消息。收到正常回复即说明模型已彻底跑通！',
      copyExamples: [
        {
          label: '首句测试词（点击复制）',
          text: '你好，请只回复“测试成功”四个字。'
        }
      ],
      tips: '若无回复，可点聊天右上角「··· → 编辑」核对模型名拼写与 API Key 额度；输入框支持发图、粘贴截图与拖拽文件。',
      hint: 'Enter 发送，Shift+Enter 换行'
    },
    {
      id: 'collab-model-setup',
      target: '.list-tabs-more [data-view="collab"]',
      fallbackTargets: ['.list-tabs-more', '#tabs-overflow-btn'],
      interactive: true,
      title: '第 5 步：进入协作室选定主模型与备用接力',
      body: '点击顶部「协作室」（或按 Alt+2）可让多个本地 CLI 与你刚建好的 API Bot 协同工作。首次进入协作室会自动弹出专属引导，教你扫描工具、指定主模型与「🛡️ ＋ 备用接力」。',
      checklist: [
        '点击「↻ 扫描」识别本机 CLI 与已接入 API Bot',
        '在右侧「成员与模型」指定主控架构师与各成员主模型',
        '调用失败时先按设定次数重试原模型，失败后再切备用模型'
      ],
      actionLabel: '立即进入协作室',
      actionClick: '.list-tabs-more [data-view="collab"]',
      actionKeepAlive: false,
      hint: '协作室支持发送图片与文本/代码附件，终稿自动汇总在右侧'
    },
    {
      id: 'feedback-and-replay',
      target: '#onboarding-open',
      fallbackTargets: ['#onboarding-menu-open', '#feedback-open', '#settings-onboarding', '.side-footer'],
      title: '随时切换教程版本与提交反馈',
      body: '遇到任何问题，可点左下角或顶部「更多 ▾ → 意见反馈」（小窗可点聊天右上角反馈图标）提交；随时点左下角「？」或「更多 ▾ → 接入模型引导」重开并切换「通用版 / QQAgent 专版」。',
      hint: '祝你在 Agent Chat 使用愉快！'
    }
  ];

  // 版本二：QQAgent 模型接入专版
  const QQAGENT_STEPS = [
    {
      id: 'welcome',
      target: null,
      showTrackPicker: true,
      title: 'QQAgent 模型接入专版 · 2 种接入方式全掌握',
      body: '本专版重点教你把 QQAgent 的模型（本机 18085 / 18088 推理服务或百炼等云端 OpenAI 兼容模型）接入 Agent Chat：既支持桌面端一键导入已有 QQAgent，也支持手动新建 API Bot 精准配置。',
      checklist: [
        '方式一（推荐桌面端）：在「API Bot」页签一键扫描并导入本机 QQ Agent',
        '方式二（通用/手动）：点「＋ 添加 Bot → 创建 API Bot」手动填入 QQAgent 模型参数',
        '支持在弹窗内实时跟随指引填写，不会遮挡输入框与保存按钮'
      ],
      hint: '可随时点击上方标签切换回「通用模型接入」；支持 ← / → 翻页'
    },
    {
      id: 'qqa-choose-way',
      target: '#tabs-overflow-btn',
      fallbackTargets: ['#workspace-apibots .qqa-panel', '#open-settings-secondary', '.list-tabs-more'],
      interactive: true,
      title: '第 1 步：桌面端一键导入本机 QQ Agent（或手动新建）',
      body: '如果你当前使用 Agent Chat 桌面端，点「更多 ▾ → API Bot」，顶部的「本机 QQ Agent」面板会自动扫描本机 QQAgent 目录（含 config.json、人设与记忆），点「接入」即可自动带入模型地址与 Key；若需手动配置或使用网页版，请点下方按钮打开「添加 Bot」。',
      checklist: [
        '桌面端一键导入：支持「重新检测」或「选择 QQ Agent 文件夹」（选安装目录或含 config.json 的 data 目录）',
        '导入后可直接在面板点「📱 手机配对」，让手机端共用电脑上的 QQAgent Bot',
        '手动新建或网页版用户：点下方「打开添加 Bot 弹窗」继续手动填写'
      ],
      actionLabel: '点我打开「添加 Bot」弹窗（手动接入）',
      actionClick: '#open-settings-secondary',
      actionKeepAlive: true,
      hint: '如想先去「API Bot」页签一键导入，也可点击左侧「更多 ▾ → API Bot」'
    },
    {
      id: 'choose-add-bot',
      target: '#add-bot-dialog button.primary',
      fallbackTargets: ['#add-bot-dialog', '#open-settings-secondary'],
      interactive: true,
      title: '第 2 步：点击「创建 API Bot」进入模型表单',
      body: '在「添加 Bot」弹窗中，选择蓝色按钮「创建 API Bot（填写模型 API，直接聊天）」。如果是接入已运行在本地的 QQAgent 模型端口，同样走此入口。',
      actionLabel: '直接打开「新建 API Bot」表单',
      actionRun: () => {
        const addDlg = document.getElementById('add-bot-dialog');
        if (addDlg && addDlg.open) addDlg.close();
        if (typeof window.openApiBotCreate === 'function') {
          window.openApiBotCreate();
        } else {
          document.querySelector('#add-bot-dialog button.primary')?.click();
        }
      },
      actionKeepAlive: true,
      hint: '打开表单后会自动推进到 QQAgent 参数填写步骤'
    },
    {
      id: 'fill-model-params',
      target: '#apibot-form-url',
      fallbackTargets: ['#apibot-form-dialog', '#apibot-form-save', '#open-settings-secondary'],
      interactive: true,
      title: '第 3 步：填写 QQAgent 模型参数并点击「创建」',
      body: '对照下方 QQAgent 真实字段逐项填入弹窗，点击底部「创建」保存即可（引导卡片可自由避让，不挡输入框）：',
      checklist: [
        'API 类型：选择「OpenAI 兼容」（value: openai）',
        'API 地址：本机 QQAgent 默认填 http://127.0.0.1:18085/v1（或 18088 / config.json 的 api.baseUrl）',
        'API Key：本机服务可填 local（或 config.json 里的 api.apiKey）；百炼云端填真实 sk-... 密钥',
        '模型：本机默认填 qwen3.8-9b（或 ornith-1.5-9b）；百炼云端填 qwen3.8-flash / qwen3.8-max',
        '上下文窗口：默认填 32768（百炼 1M 模型可按需调大，避免报「上下文预算不足」）'
      ],
      copyExamples: [
        {
          label: '模板 1 · 本机 QQAgent 默认推理服务（18085）',
          text: 'API 类型：OpenAI 兼容\nAPI 地址：http://127.0.0.1:18085/v1\nAPI Key：local\n模型：qwen3.8-9b\n上下文窗口：32768'
        },
        {
          label: '模板 2 · QQAgent 常用百炼云端模型（qwen3.8-flash）',
          text: 'API 类型：OpenAI 兼容\nAPI 地址：https://dashscope.aliyuncs.com/compatible-mode/v1\nAPI Key：你的_DASHSCOPE_API_KEY\n模型：qwen3.8-flash\n上下文窗口：131072'
        }
      ],
      tips: 'QQAgent 常见排障：① 报 500/无响应：检查本机 18085 模型服务是否已启动，且地址末尾保留 /v1；② 浏览器版看不到「本机 QQ Agent」面板属正常限制，请用桌面端或手动填地址；③ 若从 QQA 迁移后想换模型，在「编辑 API Bot」直接改「模型」与「API 地址」即可。',
      hint: '点弹窗底部「创建」保存后，引导会自动进入下一步验证回复'
    },
    {
      id: 'send-first-test',
      target: '#composer',
      fallbackTargets: ['footer.composer-area', '#text', '#conversations'],
      interactive: true,
      title: '第 4 步：发送首句测试，验证 QQAgent 模型连通',
      body: '在左侧会话列表选中刚接入的 QQAgent Bot，在底部输入框发送测试消息。收到正常回复即代表人设与模型通道均已就绪。',
      copyExamples: [
        {
          label: 'QQAgent 连通测试词（点击复制）',
          text: '你好，确认一下模型连接状态，请回复“QQAgent 模型已就绪”。'
        }
      ],
      tips: '提示：本机 18085（qwen3.8-9b）若无视觉 mmproj，发图会由服务端自动走视觉转译；若需更换对话模型，随时点右上角「··· → 编辑」修改。',
      hint: 'Enter 发送，Shift+Enter 换行'
    },
    {
      id: 'collab-model-setup',
      target: '.list-tabs-more [data-view="collab"]',
      fallbackTargets: ['.list-tabs-more', '#tabs-overflow-btn'],
      interactive: true,
      title: '第 5 步：在协作室与手机端复用你的 QQAgent Bot',
      body: '接入后的 QQAgent Bot 既可在「API Bot」面板点「📱 手机配对」让手机远程聊天，也能直接进入顶部「协作室」作为专业成员参与多 Agent 协作，并配置失败自动重试与备用模型接力。',
      actionLabel: '立即进入协作室',
      actionClick: '.list-tabs-more [data-view="collab"]',
      actionKeepAlive: false,
      hint: '协作室可为每个成员独立指定 QQAgent 模型或其它兼容模型'
    },
    {
      id: 'feedback-and-replay',
      target: '#onboarding-open',
      fallbackTargets: ['#onboarding-menu-open', '#feedback-open', '#settings-onboarding', '.side-footer'],
      title: '随时切换教程版本与提交反馈',
      body: '后续需要查看通用接入或再次回顾 QQAgent 专版，点左下角「？」或「更多 ▾ → 接入模型引导」即可重开；遇到任何连通或界面问题，点「意见反馈」直接发给我们。',
      hint: '祝你在 Agent Chat 与你的 QQAgent 相处愉快！'
    }
  ];

  const COLLAB_STEPS = [
    {
      id: 'collab-welcome',
      target: '#workspace-collab .collab-topbar',
      fallbackTargets: ['#workspace-collab'],
      title: '欢迎来到多 Agent 协作室',
      body: '在这里你可以把多个本地 CLI（如 Codex、Claude、Gemini）和平台 API Bot 编组到同一个房间，让主控架构师自动拆解任务、并行/接力执行并汇总终稿。',
      hint: '支持键盘 ← / → 切换步骤，按 Esc 可随时退出'
    },
    {
      id: 'collab-guide',
      target: '#collab-guide-btn',
      fallbackTargets: ['#workspace-collab .collab-topbar'],
      title: '📖 先看协作室说明书（核心功能全在这）',
      body: '强烈建议点开顶部「📖 说明书」快速浏览完整指南，里面详细介绍了：① 3 步立刻开工与 5 大岗位分工（主控/强执行/弱执行/审查·监工/备用）；② 🧪 5 题摸底自动排班（统一 high 思考、编码+严谨+速度打分）；③ 👁️ 监工排查与挥鞭督工；④ ⚡ 轻量直达与 @file/@diff/@feedback 快捷指令；⑤ 🛡️ 安全权限与 /rollback 一键回滚。',
      hint: '首次进入协作室会自动弹出说明书；以后随时点顶部「📖 说明书」即可重新查看'
    },
    {
      id: 'collab-rooms',
      target: '#collab-new-btn',
      fallbackTargets: ['#collab-rail', '#collab-toggle-rail'],
      title: '创建协作室与扫描工具',
      body: '点击左侧「＋ 新建」可创建新协作室，预设成员角色与默认模型；点下方「↻ 扫描」可实时探测本机可用的 CLI 工具与已接入的 API Bot。',
      hint: '小窗模式下可点顶部「房间」按钮展开或收起左侧房间列表'
    },
    {
      id: 'collab-roster',
      target: '#collab-inspector',
      fallbackTargets: ['#collab-toggle-ins', '#collab-roster-bar', '#collab-mode-select'],
      autoExpandInspector: true,
      inspectorTab: 'roster',
      title: '接入模型、成员选模与备用接力',
      body: '在右侧「成员与模型」页签中，可点「＋ 填 API Key」直接接入 OpenAI 兼容模型，或点击「＋ 添加成员」选用本机 CLI 与已接入的 API Bot；为每位成员独立选择主模型、指定主控架构师，并点「🛡️ ＋ 备用接力」配置备用模型。',
      hint: '小窗模式下会自动展开右侧面板，退出或切步时自动恢复'
    },
    {
      id: 'collab-composer',
      target: '.collab-composer',
      fallbackTargets: ['#collab-prompt', '#collab-attach-btn'],
      title: '下发目标、@成员与发送图片/文件',
      body: '在底部输入总目标后点「开始协作」即可由主控自动分工，也可输入 @成员名 定向指示特定 Agent。点击回形针图标「📎」或直接粘贴截图/拖拽文件，可一次附带最多 6 个图片或文本附件。',
      hint: '当前支持图片预览与文本/代码附件一并传给具备对应能力的成员'
    },
    {
      id: 'collab-stream-retry',
      target: '#collab-stream',
      fallbackTargets: ['#collab-phase-bar', '#collab-ins-body'],
      title: '进度追踪、终稿卡片与失败重试',
      body: '执行过程中消息流与共享黑板会实时展示阶段进度和各成员产出，完成后在右侧「最终成果」生成结构化终稿卡片。若某个成员模型调用失败，系统会先按设定次数自动重试原模型，失败后才切换备用模型；任务结束后也可点「↻ 重跑」单独重跑子任务。',
      hint: '可在右侧「成员与模型」中调整每个成员的「失败后原成员重试次数」'
    },
    {
      id: 'collab-replay',
      target: '#collab-onboarding-btn',
      fallbackTargets: ['#collab-topbar'],
      title: '随时查看说明书与重播教程',
      body: '以后需要回顾完整功能说明，可随时点击顶部「📖 说明书」；需要重新走一遍高亮分步引导，点「？」教程按钮即可。',
      hint: '现在就去点「🧪 摸底」或输入你的第一个协作目标试试吧！'
    }
  ];

  function getSteps(kind) {
    if (kind === 'collab') return COLLAB_STEPS;
    return state.track === 'qqagent' ? QQAGENT_STEPS : GENERAL_STEPS;
  }

  function findStepIndexById(steps, id) {
    return steps.findIndex((s) => s.id === id);
  }

  function isModalDialog(dlg) {
    if (!dlg || !dlg.isConnected || !dlg.hasAttribute('open')) return false;
    try {
      return dlg.matches(':modal');
    } catch {
      return Boolean(dlg.open);
    }
  }

  function pruneModalStack() {
    for (let i = MODAL_STACK.length - 1; i >= 0; i -= 1) {
      if (!isModalDialog(MODAL_STACK[i])) {
        MODAL_STACK.splice(i, 1);
      }
    }
  }

  function recordModalOpen(dlg) {
    if (!dlg || dlg.tagName !== 'DIALOG') return;
    const idx = MODAL_STACK.indexOf(dlg);
    if (idx >= 0) MODAL_STACK.splice(idx, 1);
    MODAL_STACK.push(dlg);
  }

  function recordModalClose(dlg) {
    if (!dlg) return;
    const idx = MODAL_STACK.indexOf(dlg);
    if (idx >= 0) MODAL_STACK.splice(idx, 1);
  }

  function getTopModalDialog() {
    pruneModalStack();
    if (MODAL_STACK.length) {
      return MODAL_STACK[MODAL_STACK.length - 1];
    }
    const dialogs = document.querySelectorAll('dialog[open]');
    for (let i = dialogs.length - 1; i >= 0; i -= 1) {
      if (isModalDialog(dialogs[i])) return dialogs[i];
    }
    return null;
  }

  function promoteToTopLayer(root) {
    if (!root || !root.isConnected) return;
    if (typeof root.showPopover === 'function') {
      if (root.getAttribute('popover') !== 'manual') {
        root.setAttribute('popover', 'manual');
      }
      try {
        if (!root.matches(':popover-open')) {
          root.showPopover();
        }
      } catch {}
    }
  }

  function demoteFromTopLayer(root) {
    if (!root) return;
    if (typeof root.hidePopover === 'function') {
      try {
        if (root.matches(':popover-open')) {
          root.hidePopover();
        }
      } catch {}
    }
  }

  // 关键修复：dialog.showModal() 会把该 <dialog> 之外的所有 DOM 设为 inert。
  // 即使引导卡用了 popover="manual" 浮在视觉最顶层，若 DOM 父节点仍是 document.body，也会完全点不了。
  // 将其动态挂载到当前最顶层 dialog:modal 内部后再 showPopover()，既脱离 inert 可正常交互，又不被弹窗裁剪。
  function syncRootHost(root) {
    if (!root) return;
    const topModal = state.active ? getTopModalDialog() : null;
    const targetHost = topModal || document.body;
    if (!targetHost) return;
    const parentChanged = root.parentElement !== targetHost;
    if (parentChanged) {
      demoteFromTopLayer(root);
      targetHost.appendChild(root);
    }
    if (state.active) {
      promoteToTopLayer(root);
    }
  }

  function syncOverlayElementForModal(el, topModal, shouldFloat) {
    if (!el || !el.isConnected) return;
    if (topModal && shouldFloat) {
      const needMove = el.parentElement !== topModal;
      if (needMove) {
        demoteFromTopLayer(el);
        topModal.appendChild(el);
      }
      if (typeof el.showPopover === 'function') {
        if (el.getAttribute('popover') !== 'manual') {
          el.setAttribute('popover', 'manual');
        }
        try {
          if (!el.matches(':popover-open')) {
            el.showPopover();
          }
        } catch {}
      }
    } else {
      if (el.hasAttribute('popover')) {
        demoteFromTopLayer(el);
        el.removeAttribute('popover');
      }
      if (el.parentElement !== document.body && document.body) {
        document.body.appendChild(el);
      }
    }
  }

  function syncGlobalOverlays() {
    const topModal = getTopModalDialog();
    const toastStack = document.getElementById('toast-stack');
    if (toastStack) {
      syncOverlayElementForModal(toastStack, topModal, toastStack.children.length > 0);
    }
    const attentionStack = document.getElementById('attention-stack');
    if (attentionStack) {
      syncOverlayElementForModal(attentionStack, topModal, attentionStack.children.length > 0);
    }
    const actionFeedback = document.getElementById('action-feedback');
    if (actionFeedback) {
      syncOverlayElementForModal(actionFeedback, topModal, Boolean(actionFeedback.textContent && actionFeedback.textContent.trim()));
    }
    const contextMenu = document.getElementById('context-menu');
    if (contextMenu) {
      const fishPanel = document.getElementById('fish-overlay');
      const fishActive = Boolean(fishPanel && !fishPanel.hidden);
      if (!fishActive) {
        const menuVisible = !contextMenu.classList.contains('hidden') && contextMenu.children.length > 0;
        syncOverlayElementForModal(contextMenu, topModal, menuVisible);
      }
    }
  }

  function syncAllModalLayers() {
    ensureStyles();
    syncGlobalOverlays();
    const root = document.getElementById(ROOT_ID);
    if (root && state.active) {
      syncRootHost(root);
      scheduleReposition();
    } else if (root && root.parentElement !== document.body && document.body) {
      demoteFromTopLayer(root);
      document.body.appendChild(root);
    }
  }

  function scheduleModalLayerSync() {
    if (state.modalSyncRafId) return;
    state.modalSyncRafId = requestAnimationFrame(() => {
      state.modalSyncRafId = 0;
      syncAllModalLayers();
    });
  }

  function bindOverlayElementObservers() {
    if (!overlayElObserver || typeof MutationObserver === 'undefined') return;
    ['toast-stack', 'attention-stack', 'context-menu'].forEach((id) => {
      const el = document.getElementById(id);
      if (el && !el.dataset.obOverlayWatched) {
        el.dataset.obOverlayWatched = '1';
        overlayElObserver.observe(el, {
          childList: true,
          attributes: id === 'context-menu',
          attributeFilter: id === 'context-menu' ? ['class'] : undefined
        });
      }
    });
  }

  function installModalLayerGuards() {
    if (modalHooksInstalled) return;
    modalHooksInstalled = true;

    if (typeof HTMLDialogElement !== 'undefined' && HTMLDialogElement.prototype && !HTMLDialogElement.prototype.__acModalGuardPatched) {
      const origShowModal = HTMLDialogElement.prototype.showModal;
      HTMLDialogElement.prototype.showModal = function () {
        const res = origShowModal.apply(this, arguments);
        recordModalOpen(this);
        queueMicrotask(() => syncAllModalLayers());
        return res;
      };
      HTMLDialogElement.prototype.__acModalGuardPatched = true;
    }

    document.addEventListener('close', (e) => {
      const target = e.target;
      if (target && target.tagName === 'DIALOG') {
        recordModalClose(target);
        scheduleModalLayerSync();
      }
    }, true);

    document.addEventListener('cancel', (e) => {
      const target = e.target;
      if (target && target.id === 'apibot-form-dialog') {
        state.saveClickedAt = 0;
      }
    }, true);

    if (typeof MutationObserver !== 'undefined' && document.body) {
      overlayElObserver = new MutationObserver(() => {
        scheduleModalLayerSync();
      });
      bindOverlayElementObservers();

      bodyChildObserver = new MutationObserver((mutations) => {
        let needSync = false;
        let needRebindOverlays = false;
        for (const m of mutations) {
          for (const node of m.addedNodes) {
            if (!node || node.nodeType !== 1) continue;
            if (node.id === 'action-feedback' || node.tagName === 'DIALOG') {
              needSync = true;
            }
            if (node.id === 'toast-stack' || node.id === 'attention-stack' || node.id === 'context-menu') {
              needRebindOverlays = true;
              needSync = true;
            }
          }
        }
        if (needRebindOverlays) bindOverlayElementObservers();
        if (needSync) scheduleModalLayerSync();
      });
      bodyChildObserver.observe(document.body, {
        childList: true,
        subtree: false
      });

      dialogOpenObserver = new MutationObserver((mutations) => {
        let needSync = false;
        for (const m of mutations) {
          const t = m.target;
          if (!t || t.tagName !== 'DIALOG') continue;
          if (t.hasAttribute('open')) {
            if (isModalDialog(t)) recordModalOpen(t);
          } else {
            recordModalClose(t);
          }
          needSync = true;
        }
        if (needSync) scheduleModalLayerSync();
      });
      dialogOpenObserver.observe(document.body, {
        subtree: true,
        attributes: true,
        attributeFilter: ['open']
      });
    }
  }

  function ensureStyles() {
    if (document.getElementById(STYLE_ID)) return;
    const style = document.createElement('style');
    style.id = STYLE_ID;
    style.textContent = `
      #${ROOT_ID} {
        --ac-ob-bg: #ffffff;
        --ac-ob-fg: #0f172a;
        --ac-ob-muted: #64748b;
        --ac-ob-border: rgba(15, 23, 42, 0.12);
        --ac-ob-accent: var(--accent, #2563eb);
        --ac-ob-accent-fg: #ffffff;
        --ac-ob-surface: #f1f5f9;
        position: fixed;
        inset: 0;
        width: 100vw;
        height: 100vh;
        max-width: none;
        max-height: none;
        margin: 0;
        padding: 0;
        border: none;
        background: transparent;
        overflow: visible;
        z-index: 2147483000;
        pointer-events: none;
        font-family: inherit;
        text-align: left;
        font-size: 14px;
        font-weight: 400;
        line-height: 1.5;
        color: var(--ac-ob-fg);
      }
      #${ROOT_ID}::backdrop {
        display: none;
        background: transparent;
        pointer-events: none;
      }
      #toast-stack[popover],
      #attention-stack[popover],
      #action-feedback[popover],
      #context-menu[popover] {
        margin: 0;
        overflow: visible;
      }
      #toast-stack[popover]::backdrop,
      #attention-stack[popover]::backdrop,
      #action-feedback[popover]::backdrop,
      #context-menu[popover]::backdrop {
        display: none;
        background: transparent;
        pointer-events: none;
      }
      #toast-stack[popover],
      #attention-stack[popover] {
        inset: auto;
        padding: 0;
        border: none;
        background: transparent;
        color: inherit;
      }
      #toast-stack[popover] {
        top: calc(14px + var(--safe-top, 0px));
        left: 50%;
        transform: translateX(-50%);
      }
      #attention-stack[popover] {
        top: calc(82px + var(--safe-top, 0px));
        right: 14px;
      }
      #action-feedback[popover] {
        inset: auto;
        bottom: 20px;
        left: 50%;
        transform: translateX(-50%);
        border: none;
      }
      #context-menu[popover] {
        inset: auto;
      }
      html[data-theme="dark"] #${ROOT_ID} {
        --ac-ob-bg: var(--ink-2, #1e293b);
        --ac-ob-fg: #f8fafc;
        --ac-ob-muted: var(--ink-t3, #94a3b8);
        --ac-ob-border: rgba(148, 163, 184, 0.22);
        --ac-ob-surface: var(--ink-1, #0f172a);
      }
      #${ROOT_ID}.hidden {
        display: none;
      }
      .ac-ob-blocker {
        position: fixed;
        inset: 0;
        pointer-events: auto;
        background: transparent;
        transition: background-color 0.24s cubic-bezier(0.22, 1, 0.36, 1), opacity 0.24s cubic-bezier(0.22, 1, 0.36, 1);
      }
      .ac-ob-blocker.is-passthrough {
        pointer-events: none;
      }
      .ac-ob-blocker.is-dimmed {
        background: rgba(15, 23, 42, 0.44);
      }
      .ac-ob-spotlight {
        position: fixed;
        top: 0;
        left: 0;
        border-radius: 10px;
        box-shadow: 0 0 0 2px var(--ac-ob-accent), 0 0 0 6px rgba(37, 99, 235, 0.16);
        pointer-events: none;
        opacity: 1;
        transform: translate3d(0, 0, 0);
        will-change: transform, opacity;
        transition: transform 0.26s cubic-bezier(0.22, 1, 0.36, 1), width 0.26s cubic-bezier(0.22, 1, 0.36, 1), height 0.26s cubic-bezier(0.22, 1, 0.36, 1), opacity 0.22s cubic-bezier(0.22, 1, 0.36, 1);
      }
      .ac-ob-spotlight.is-soft {
        box-shadow: 0 0 0 2px var(--ac-ob-accent), 0 0 0 5px rgba(37, 99, 235, 0.14);
      }
      .ac-ob-spotlight.hidden {
        opacity: 0;
        pointer-events: none;
      }
      .ac-ob-card {
        position: fixed;
        top: 0;
        left: 0;
        width: min(420px, calc(100vw - 20px));
        max-height: calc(100dvh - 20px);
        overflow-y: auto;
        background: var(--ac-ob-bg);
        color: var(--ac-ob-fg);
        border: 1px solid var(--ac-ob-border);
        border-radius: 14px;
        box-shadow: 0 12px 28px rgba(2, 6, 23, 0.24);
        padding: 15px 17px 14px;
        pointer-events: auto;
        z-index: 2147483001;
        box-sizing: border-box;
        opacity: 1;
        transform: translate3d(0, 0, 0);
        will-change: transform, opacity;
        transition: transform 0.26s cubic-bezier(0.22, 1, 0.36, 1), opacity 0.22s cubic-bezier(0.22, 1, 0.36, 1);
      }
      .ac-ob-card.is-entering {
        opacity: 0;
      }
      .ac-ob-card-content {
        opacity: 1;
        transition: opacity 0.16s cubic-bezier(0.22, 1, 0.36, 1);
        will-change: opacity;
      }
      .ac-ob-card-content.is-switching {
        opacity: 0.35;
      }
      .ac-ob-head {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 8px;
        margin-bottom: 8px;
        flex-wrap: wrap;
      }
      .ac-ob-head-left {
        display: flex;
        align-items: center;
        gap: 6px;
        flex-wrap: wrap;
      }
      .ac-ob-step {
        display: inline-flex;
        align-items: center;
        font-size: 12px;
        font-weight: 600;
        color: var(--ac-ob-accent);
        background: var(--ac-ob-surface);
        padding: 2px 9px;
        border-radius: 999px;
      }
      .ac-ob-track-pills {
        display: inline-flex;
        align-items: center;
        background: var(--ac-ob-surface);
        border: 1px solid var(--ac-ob-border);
        border-radius: 999px;
        padding: 2px;
        gap: 2px;
      }
      .ac-ob-track-pill {
        appearance: none;
        border: none;
        background: transparent;
        color: var(--ac-ob-muted);
        font-size: 11px;
        font-weight: 600;
        padding: 2px 8px;
        border-radius: 999px;
        cursor: pointer;
      }
      .ac-ob-track-pill.is-active {
        background: var(--ac-ob-accent);
        color: var(--ac-ob-accent-fg);
      }
      .ac-ob-track-picker {
        display: grid;
        grid-template-columns: 1fr 1fr;
        gap: 8px;
        margin-top: 10px;
      }
      .ac-ob-track-card {
        appearance: none;
        text-align: left;
        background: var(--ac-ob-surface);
        border: 1.5px solid var(--ac-ob-border);
        border-radius: 10px;
        padding: 9px 10px;
        cursor: pointer;
        color: var(--ac-ob-fg);
        display: flex;
        flex-direction: column;
        gap: 3px;
        transition: border-color 0.15s ease, background 0.15s ease;
      }
      .ac-ob-track-card:hover {
        border-color: var(--ac-ob-accent);
      }
      .ac-ob-track-card.is-selected {
        border-color: var(--ac-ob-accent);
        box-shadow: inset 0 0 0 1px var(--ac-ob-accent);
      }
      .ac-ob-track-card b {
        font-size: 12.5px;
        line-height: 1.3;
      }
      .ac-ob-track-card span {
        font-size: 11px;
        line-height: 1.35;
        color: var(--ac-ob-muted);
      }
      .ac-ob-close {
        appearance: none;
        border: none;
        background: transparent;
        color: var(--ac-ob-muted);
        font-size: 18px;
        line-height: 1;
        cursor: pointer;
        padding: 4px 6px;
        border-radius: 6px;
      }
      .ac-ob-close:hover {
        color: var(--ac-ob-fg);
        background: var(--ac-ob-surface);
      }
      .ac-ob-title {
        margin: 0 0 6px;
        font-size: 16px;
        font-weight: 700;
        line-height: 1.35;
      }
      .ac-ob-body {
        margin: 0;
        font-size: 13.5px;
        line-height: 1.6;
        color: var(--ac-ob-fg);
      }
      .ac-ob-hint {
        margin: 8px 0 0;
        font-size: 12px;
        line-height: 1.45;
        color: var(--ac-ob-muted);
      }
      .ac-ob-dots {
        display: flex;
        align-items: center;
        gap: 5px;
        margin-top: 12px;
      }
      .ac-ob-dot {
        width: 6px;
        height: 6px;
        border-radius: 999px;
        background: var(--ac-ob-border);
        transition: width 0.2s ease, background 0.2s ease;
      }
      .ac-ob-dot.is-active {
        width: 16px;
        background: var(--ac-ob-accent);
      }
      .ac-ob-actions {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 8px;
        margin-top: 14px;
      }
      .ac-ob-actions-right {
        display: flex;
        align-items: center;
        gap: 8px;
      }
      .ac-ob-btn {
        appearance: none;
        border: 1px solid var(--ac-ob-border);
        background: transparent;
        color: var(--ac-ob-fg);
        font-size: 13px;
        font-weight: 500;
        padding: 6px 12px;
        border-radius: 8px;
        cursor: pointer;
        white-space: nowrap;
      }
      .ac-ob-btn:hover {
        background: var(--ac-ob-surface);
      }
      .ac-ob-btn.ghost {
        border-color: transparent;
        color: var(--ac-ob-muted);
        padding-left: 6px;
        padding-right: 6px;
      }
      .ac-ob-btn.primary {
        background: var(--ac-ob-accent);
        border-color: var(--ac-ob-accent);
        color: var(--ac-ob-accent-fg);
      }
      .ac-ob-btn.primary:hover {
        filter: brightness(1.06);
      }
      .ac-ob-btn:disabled {
        opacity: 0.45;
        cursor: not-allowed;
      }
      .ac-ob-checklist {
        margin: 8px 0 0;
        padding: 8px 10px;
        list-style: none;
        background: var(--ac-ob-surface);
        border: 1px solid var(--ac-ob-border);
        border-radius: 10px;
        display: flex;
        flex-direction: column;
        gap: 4px;
        font-size: 12.5px;
        line-height: 1.45;
      }
      .ac-ob-checklist li::before {
        content: '• ';
        color: var(--ac-ob-accent);
        font-weight: 700;
      }
      .ac-ob-examples {
        margin-top: 8px;
        display: flex;
        flex-direction: column;
        gap: 8px;
      }
      .ac-ob-example {
        background: var(--ac-ob-surface);
        border: 1px solid var(--ac-ob-border);
        border-radius: 10px;
        padding: 8px 10px;
      }
      .ac-ob-example-head {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 8px;
        margin-bottom: 5px;
        font-size: 12px;
        font-weight: 600;
        color: var(--ac-ob-fg);
      }
      .ac-ob-copy-btn {
        appearance: none;
        border: 1px solid var(--ac-ob-border);
        background: var(--ac-ob-bg);
        color: var(--ac-ob-accent);
        font-size: 11.5px;
        font-weight: 600;
        padding: 2px 8px;
        border-radius: 6px;
        cursor: pointer;
        flex-shrink: 0;
      }
      .ac-ob-copy-btn:hover {
        background: var(--ac-ob-accent);
        color: var(--ac-ob-accent-fg);
      }
      .ac-ob-example pre {
        margin: 0;
        font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
        font-size: 11.5px;
        line-height: 1.45;
        white-space: pre-wrap;
        word-break: break-word;
        color: var(--ac-ob-fg);
      }
      .ac-ob-tips {
        margin: 8px 0 0;
        padding: 7px 10px;
        border-left: 3px solid var(--ac-ob-accent);
        background: var(--ac-ob-surface);
        border-radius: 0 8px 8px 0;
        font-size: 12px;
        line-height: 1.45;
        color: var(--ac-ob-fg);
      }
      .ac-ob-try-wrap {
        margin-top: 9px;
      }
      .ac-ob-try-btn {
        width: 100%;
        text-align: center;
        border-color: var(--ac-ob-accent);
        color: var(--ac-ob-accent);
        font-weight: 600;
      }
      @media (max-width: 560px) {
        .ac-ob-card {
          padding: 12px 13px 11px;
          max-height: calc(100dvh - 16px);
        }
        .ac-ob-title {
          font-size: 15px;
        }
        .ac-ob-track-picker {
          grid-template-columns: 1fr;
        }
      }
    `;
    document.head.appendChild(style);
  }

  function ensureRoot() {
    ensureStyles();
    let root = document.getElementById(ROOT_ID);
    if (root) return root;
    root = document.createElement('div');
    root.id = ROOT_ID;
    root.className = 'hidden';
    if (typeof root.showPopover === 'function') {
      root.setAttribute('popover', 'manual');
    }
    root.setAttribute('role', 'dialog');
    root.setAttribute('aria-modal', 'false');
    root.setAttribute('aria-label', '新手引导');
    root.innerHTML = `
      <div class="ac-ob-blocker"></div>
      <div class="ac-ob-spotlight hidden"></div>
      <div class="ac-ob-card is-entering" tabindex="-1">
        <div class="ac-ob-head">
          <div class="ac-ob-head-left">
            <span class="ac-ob-step"></span>
            <div class="ac-ob-track-pills" style="display:none">
              <button type="button" class="ac-ob-track-pill" data-ob-track="general">通用模型</button>
              <button type="button" class="ac-ob-track-pill" data-ob-track="qqagent">QQAgent 专版</button>
            </div>
          </div>
          <button type="button" class="ac-ob-close" title="跳过引导 (Esc)" aria-label="跳过引导">×</button>
        </div>
        <div class="ac-ob-card-content">
          <h3 class="ac-ob-title"></h3>
          <p class="ac-ob-body"></p>
          <div class="ac-ob-track-picker" style="display:none">
            <button type="button" class="ac-ob-track-card" data-ob-pick="general">
              <b>版本一：通用模型接入</b>
              <span>Ollama 本地 / OpenAI / DeepSeek 兼容接口</span>
            </button>
            <button type="button" class="ac-ob-track-card" data-ob-pick="qqagent">
              <b>版本二：QQAgent 模型专版</b>
              <span>一键导入本机 QQA 或对接 18085 / 百炼模型</span>
            </button>
          </div>
          <ul class="ac-ob-checklist" style="display:none"></ul>
          <div class="ac-ob-examples" style="display:none"></div>
          <p class="ac-ob-tips" style="display:none"></p>
          <div class="ac-ob-try-wrap" style="display:none">
            <button type="button" class="ac-ob-btn ac-ob-try-btn" data-ob-action="try"></button>
          </div>
          <p class="ac-ob-hint"></p>
        </div>
        <div class="ac-ob-dots"></div>
        <div class="ac-ob-actions">
          <button type="button" class="ac-ob-btn ghost" data-ob-action="skip">跳过引导</button>
          <div class="ac-ob-actions-right">
            <button type="button" class="ac-ob-btn" data-ob-action="prev">上一步</button>
            <button type="button" class="ac-ob-btn primary" data-ob-action="next">下一步</button>
          </div>
        </div>
      </div>
    `;
    document.body.appendChild(root);

    const refs = {
      blocker: root.querySelector('.ac-ob-blocker'),
      spotlight: root.querySelector('.ac-ob-spotlight'),
      card: root.querySelector('.ac-ob-card'),
      content: root.querySelector('.ac-ob-card-content'),
      stepLabel: root.querySelector('.ac-ob-step'),
      pillsWrap: root.querySelector('.ac-ob-track-pills'),
      pillBtns: Array.from(root.querySelectorAll('[data-ob-track]')),
      pickerWrap: root.querySelector('.ac-ob-track-picker'),
      pickBtns: Array.from(root.querySelectorAll('[data-ob-pick]')),
      title: root.querySelector('.ac-ob-title'),
      body: root.querySelector('.ac-ob-body'),
      checklist: root.querySelector('.ac-ob-checklist'),
      examples: root.querySelector('.ac-ob-examples'),
      tips: root.querySelector('.ac-ob-tips'),
      tryWrap: root.querySelector('.ac-ob-try-wrap'),
      tryBtn: root.querySelector('[data-ob-action="try"]'),
      hint: root.querySelector('.ac-ob-hint'),
      dots: root.querySelector('.ac-ob-dots'),
      prevBtn: root.querySelector('[data-ob-action="prev"]'),
      nextBtn: root.querySelector('[data-ob-action="next"]'),
      skipBtn: root.querySelector('[data-ob-action="skip"]')
    };
    root._obRefs = refs;

    root.querySelector('.ac-ob-close').addEventListener('click', () => stop('skipped'));
    refs.skipBtn.addEventListener('click', () => stop('skipped'));
    refs.prevBtn.addEventListener('click', () => prev());
    refs.nextBtn.addEventListener('click', () => next());
    refs.blocker.addEventListener('click', (e) => {
      e.stopPropagation();
    });
    ['click', 'mousedown', 'pointerdown'].forEach((evt) => {
      refs.card.addEventListener(evt, (e) => {
        e.stopPropagation();
      });
    });

    refs.examples.addEventListener('click', async (e) => {
      const copyBtn = e.target && e.target.closest ? e.target.closest('.ac-ob-copy-btn') : null;
      if (!copyBtn) return;
      const box = copyBtn.closest('.ac-ob-example');
      const text = box && box.dataset ? box.dataset.copyText : '';
      if (!text) return;
      try {
        await navigator.clipboard.writeText(text);
        copyBtn.textContent = '已复制 ✓';
      } catch {
        copyBtn.textContent = '请手动复制';
      }
      setTimeout(() => {
        if (copyBtn.isConnected) copyBtn.textContent = '复制';
      }, 1600);
    });

    refs.pillBtns.forEach((btn) => {
      btn.addEventListener('click', () => switchTrack(btn.dataset.obTrack));
    });
    refs.pickBtns.forEach((btn) => {
      btn.addEventListener('click', () => switchTrack(btn.dataset.obPick));
    });

    return root;
  }

  function switchTrack(newTrack) {
    const normalized = newTrack === 'qqagent' ? 'qqagent' : 'general';
    if (state.track === normalized) return;
    const prevSteps = getSteps('main');
    const currentId = prevSteps[state.stepIndex]?.id || 'welcome';
    saveTrack(normalized);
    if (state.active && state.tourKind === 'main') {
      const nextSteps = getSteps('main');
      const matched = findStepIndexById(nextSteps, currentId);
      state.stepIndex = matched >= 0 ? matched : Math.min(state.stepIndex, nextSteps.length - 1);
      renderStep();
    }
  }

  function geoChanged(a, b, threshold = 1) {
    if (a === undefined || a === null) return true;
    return Math.abs(a - b) > threshold;
  }

  function applyCardPosition(card, cardX, cardY) {
    const prev = state.lastGeo || (state.lastGeo = {});
    const x = Math.round(cardX);
    const y = Math.round(cardY);
    if (geoChanged(prev.cardX, x) || geoChanged(prev.cardY, y)) {
      card.style.transform = `translate3d(${x}px, ${y}px, 0)`;
      prev.cardX = x;
      prev.cardY = y;
    }
  }

  function applySpotlightGeometry(spotlight, visible, sx, sy, sw, sh, isSoft) {
    const prev = state.lastGeo || (state.lastGeo = {});
    if (!visible) {
      if (prev.spotVisible !== false) {
        spotlight.classList.add('hidden');
        prev.spotVisible = false;
      }
      return;
    }
    if (prev.spotVisible !== true) {
      spotlight.classList.remove('hidden');
      prev.spotVisible = true;
    }
    if (prev.spotSoft !== isSoft) {
      spotlight.classList.toggle('is-soft', isSoft);
      prev.spotSoft = isSoft;
    }
    const x = Math.round(sx);
    const y = Math.round(sy);
    const w = Math.round(sw);
    const h = Math.round(sh);
    if (geoChanged(prev.spotX, x) || geoChanged(prev.spotY, y)) {
      spotlight.style.transform = `translate3d(${x}px, ${y}px, 0)`;
      prev.spotX = x;
      prev.spotY = y;
    }
    if (geoChanged(prev.spotW, w)) {
      spotlight.style.width = `${w}px`;
      prev.spotW = w;
    }
    if (geoChanged(prev.spotH, h)) {
      spotlight.style.height = `${h}px`;
      prev.spotH = h;
    }
  }

  function positionElements() {
    if (!state.active) return;
    const root = document.getElementById(ROOT_ID);
    if (!root || !root._obRefs) return;
    const refs = root._obRefs;
    const steps = getSteps(state.tourKind);
    const step = steps[state.stepIndex];
    const { blocker, spotlight, card } = refs;

    const topModal = getTopModalDialog();
    const anyModalOpen = Boolean(topModal);
    const passthrough = Boolean(step.interactive || anyModalOpen);
    const prev = state.lastGeo || (state.lastGeo = {});
    if (prev.passthrough !== passthrough) {
      blocker.classList.toggle('is-passthrough', passthrough);
      prev.passthrough = passthrough;
    }

    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const cardRect = card.getBoundingClientRect();
    const cw = cardRect.width || Math.min(420, vw - 20);
    const ch = cardRect.height || 240;

    const targetEl = resolveTarget(step);
    const rect = targetEl ? targetEl.getBoundingClientRect() : null;
    const outOfView = !rect || rect.bottom < 0 || rect.top > vh || rect.right < 0 || rect.left > vw;

    if (outOfView) {
      applySpotlightGeometry(spotlight, false);
      const dimmed = !passthrough;
      if (prev.dimmed !== dimmed) {
        blocker.classList.toggle('is-dimmed', dimmed);
        prev.dimmed = dimmed;
      }
      applyCardPosition(card, Math.max(10, (vw - cw) / 2), Math.max(10, (vh - ch) / 2));
      return;
    }

    if (prev.dimmed !== false) {
      blocker.classList.remove('is-dimmed');
      prev.dimmed = false;
    }

    const pad = 6;
    const sx = Math.max(2, rect.left - pad);
    const sy = Math.max(2, rect.top - pad);
    const sw = Math.min(vw - 4, rect.width + pad * 2);
    const sh = Math.min(vh - 4, rect.height + pad * 2);
    applySpotlightGeometry(spotlight, true, sx, sy, sw, sh, passthrough);

    const margin = 12;
    const gap = 14;
    // 当任意模态弹窗打开时，优先把引导卡放在弹窗外侧（右/左），避免遮挡表单输入
    const avoidRect = topModal ? topModal.getBoundingClientRect() : rect;

    let top;
    let left;

    const spaceRight = vw - avoidRect.right - gap - margin;
    const spaceLeft = avoidRect.left - gap - margin;
    const spaceBelow = vh - avoidRect.bottom - gap - margin;
    const spaceAbove = avoidRect.top - gap - margin;

    if (anyModalOpen) {
      if (spaceRight >= cw) {
        top = Math.max(margin, avoidRect.top);
        left = avoidRect.right + gap;
      } else if (spaceLeft >= cw) {
        top = Math.max(margin, avoidRect.top);
        left = avoidRect.left - cw - gap;
      } else if (spaceBelow >= Math.min(ch, 240)) {
        top = avoidRect.bottom + gap;
        left = avoidRect.left + avoidRect.width / 2 - cw / 2;
      } else if (spaceAbove >= Math.min(ch, 240)) {
        top = avoidRect.top - ch - gap;
        left = avoidRect.left + avoidRect.width / 2 - cw / 2;
      } else {
        // 小窗下弹窗占满屏幕时，靠右下角贴边停靠，尽量不挡住中间输入框
        left = vw - cw - margin;
        top = vh - Math.min(ch, vh * 0.48) - margin;
      }
    } else if (spaceBelow >= ch) {
      top = rect.bottom + gap;
      left = rect.left + rect.width / 2 - cw / 2;
    } else if (spaceAbove >= ch) {
      top = rect.top - ch - gap;
      left = rect.left + rect.width / 2 - cw / 2;
    } else if (spaceRight >= cw) {
      top = rect.top + rect.height / 2 - ch / 2;
      left = rect.right + gap;
    } else if (spaceLeft >= cw) {
      top = rect.top + rect.height / 2 - ch / 2;
      left = rect.left - cw - gap;
    } else {
      left = (vw - cw) / 2;
      top = (vh - ch) / 2;
    }

    left = Math.max(margin, Math.min(vw - cw - margin, left));
    top = Math.max(margin, Math.min(vh - ch - margin, top));
    applyCardPosition(card, left, top);
  }

  function scheduleReposition() {
    if (!state.active || state.rafId) return;
    state.rafId = requestAnimationFrame(() => {
      state.rafId = 0;
      positionElements();
    });
  }

  function restoreInspectorState() {
    const sec = document.getElementById('workspace-collab');
    if (state.autoOpenedInspector) {
      state.autoOpenedInspector = false;
      if (sec && sec.classList.contains('show-inspector')) {
        const toggleBtn = document.getElementById('collab-toggle-ins');
        if (toggleBtn) toggleBtn.click();
        else sec.classList.remove('show-inspector');
      }
    }
    if (state.prevInspectorTab) {
      const prevTab = state.prevInspectorTab;
      state.prevInspectorTab = '';
      const tabBtn = document.querySelector(`#collab-ins-tabs button[data-tab="${prevTab}"]`);
      if (tabBtn && !tabBtn.classList.contains('active')) tabBtn.click();
    }
  }

  function syncInspectorForStep(step) {
    if (!step || !step.autoExpandInspector) {
      restoreInspectorState();
      return;
    }
    const sec = document.getElementById('workspace-collab');
    if (!sec) return;
    if (window.innerWidth <= 1080 && !sec.classList.contains('show-inspector')) {
      const toggleBtn = document.getElementById('collab-toggle-ins');
      if (toggleBtn) {
        toggleBtn.click();
        state.autoOpenedInspector = true;
      }
    }
    if (step.inspectorTab) {
      const targetTab = document.querySelector(`#collab-ins-tabs button[data-tab="${step.inspectorTab}"]`);
      const activeTab = document.querySelector('#collab-ins-tabs button.active');
      if (targetTab && !targetTab.classList.contains('active')) {
        if (!state.prevInspectorTab && activeTab?.dataset?.tab) {
          state.prevInspectorTab = activeTab.dataset.tab;
        }
        targetTab.click();
      }
    }
  }

  function renderChecklist(checklistEl, items) {
    if (!Array.isArray(items) || !items.length) {
      checklistEl.style.display = 'none';
      return;
    }
    const existing = checklistEl.children;
    for (let i = 0; i < items.length; i += 1) {
      let li = existing[i];
      if (!li) {
        li = document.createElement('li');
        checklistEl.appendChild(li);
      }
      if (li.textContent !== items[i]) li.textContent = items[i];
      if (li.style.display === 'none') li.style.display = '';
    }
    for (let i = items.length; i < existing.length; i += 1) {
      existing[i].style.display = 'none';
    }
    checklistEl.style.display = 'flex';
  }

  function renderExamples(examplesEl, examples) {
    if (!Array.isArray(examples) || !examples.length) {
      examplesEl.style.display = 'none';
      return;
    }
    const existing = examplesEl.children;
    for (let i = 0; i < examples.length; i += 1) {
      const ex = examples[i];
      let box = existing[i];
      if (!box) {
        box = document.createElement('div');
        box.className = 'ac-ob-example';
        const head = document.createElement('div');
        head.className = 'ac-ob-example-head';
        const label = document.createElement('span');
        const copyBtn = document.createElement('button');
        copyBtn.type = 'button';
        copyBtn.className = 'ac-ob-copy-btn';
        copyBtn.textContent = '复制';
        head.append(label, copyBtn);
        const pre = document.createElement('pre');
        box.append(head, pre);
        examplesEl.appendChild(box);
      }
      const head = box.firstElementChild;
      const label = head.firstElementChild;
      const copyBtn = head.lastElementChild;
      const pre = box.lastElementChild;
      if (label.textContent !== ex.label) label.textContent = ex.label;
      if (pre.textContent !== ex.text) pre.textContent = ex.text;
      if (copyBtn.textContent !== '复制') copyBtn.textContent = '复制';
      box.dataset.copyText = ex.text;
      if (box.style.display === 'none') box.style.display = '';
    }
    for (let i = examples.length; i < existing.length; i += 1) {
      existing[i].style.display = 'none';
    }
    examplesEl.style.display = 'flex';
  }

  function renderDots(dotsEl, total, activeIndex) {
    const existing = dotsEl.children;
    if (existing.length !== total) {
      const frag = document.createDocumentFragment();
      for (let i = 0; i < total; i += 1) {
        const span = document.createElement('span');
        span.className = i === activeIndex ? 'ac-ob-dot is-active' : 'ac-ob-dot';
        frag.appendChild(span);
      }
      dotsEl.replaceChildren(frag);
      return;
    }
    for (let i = 0; i < total; i += 1) {
      existing[i].classList.toggle('is-active', i === activeIndex);
    }
  }

  function renderStep() {
    if (!state.active) return;
    const root = ensureRoot();
    const refs = root._obRefs;
    syncRootHost(root);

    const steps = getSteps(state.tourKind);
    const step = steps[state.stepIndex];
    syncInspectorForStep(step);
    const total = steps.length;
    const prefix = state.tourKind === 'collab'
      ? '协作室引导 · '
      : (state.track === 'qqagent' ? 'QQAgent 专版 · ' : '通用模型 · ');

    if (state.stepFadeTimer) {
      clearTimeout(state.stepFadeTimer);
      state.stepFadeTimer = 0;
    }
    refs.content.classList.add('is-switching');

    refs.stepLabel.textContent = `${prefix}${state.stepIndex + 1} / ${total}`;

    if (state.tourKind === 'main') {
      refs.pillsWrap.style.display = 'inline-flex';
      refs.pillBtns.forEach((btn) => {
        btn.classList.toggle('is-active', btn.dataset.obTrack === state.track);
      });
    } else {
      refs.pillsWrap.style.display = 'none';
    }

    if (state.tourKind === 'main' && step.showTrackPicker) {
      refs.pickerWrap.style.display = 'grid';
      refs.pickBtns.forEach((btn) => {
        btn.classList.toggle('is-selected', btn.dataset.obPick === state.track);
      });
    } else {
      refs.pickerWrap.style.display = 'none';
    }

    refs.title.textContent = step.title;
    refs.body.textContent = step.body;
    renderChecklist(refs.checklist, step.checklist);
    renderExamples(refs.examples, step.copyExamples);

    refs.tips.textContent = step.tips || '';
    refs.tips.style.display = step.tips ? 'block' : 'none';

    if (step.actionLabel && (step.actionClick || typeof step.actionRun === 'function')) {
      refs.tryBtn.textContent = step.actionLabel;
      refs.tryBtn.onclick = () => {
        const keepAlive = step.actionKeepAlive === true;
        if (!keepAlive) {
          stop('skipped');
        }
        setTimeout(() => {
          if (typeof step.actionRun === 'function') {
            step.actionRun();
          } else if (step.actionClick) {
            const target = document.querySelector(step.actionClick);
            if (target && typeof target.click === 'function') {
              target.click();
            }
          }
          if (keepAlive) {
            setTimeout(() => {
              if (state.active) {
                syncRootHost(document.getElementById(ROOT_ID));
                scheduleReposition();
              }
            }, 80);
          }
        }, 40);
      };
      refs.tryWrap.style.display = 'block';
    } else {
      refs.tryBtn.onclick = null;
      refs.tryWrap.style.display = 'none';
    }

    refs.hint.textContent = step.hint || '';
    refs.hint.style.display = step.hint ? 'block' : 'none';

    renderDots(refs.dots, total, state.stepIndex);

    refs.prevBtn.disabled = state.stepIndex === 0;
    refs.prevBtn.style.display = state.stepIndex === 0 ? 'none' : '';
    refs.nextBtn.textContent = state.stepIndex === total - 1 ? '完成引导' : '下一步';
    refs.skipBtn.style.display = state.stepIndex === total - 1 ? 'none' : '';

    const targetEl = resolveTarget(step);
    if (targetEl && typeof targetEl.scrollIntoView === 'function') {
      try {
        targetEl.scrollIntoView({ block: 'nearest', inline: 'nearest' });
      } catch {}
    }

    scheduleReposition();
    requestAnimationFrame(() => {
      if (refs.card.classList.contains('is-entering')) {
        refs.card.classList.remove('is-entering');
      }
      refs.content.classList.remove('is-switching');
    });
  }

  function jumpToStepId(id) {
    if (!state.active || state.tourKind !== 'main') return false;
    const steps = getSteps('main');
    const idx = findStepIndexById(steps, id);
    if (idx < 0 || idx === state.stepIndex) return false;
    state.stepIndex = idx;
    renderStep();
    return true;
  }

  function observeBotDialogs() {
    if (state.dialogObserver || typeof MutationObserver === 'undefined') return;
    const watchIds = ['add-bot-dialog', 'apibot-form-dialog'];
    state.dialogObserver = new MutationObserver((mutations) => {
      if (!state.active || state.tourKind !== 'main') return;
      for (const m of mutations) {
        if (m.type !== 'attributes' || m.attributeName !== 'open') continue;
        const dlg = m.target;
        const id = dlg.id;
        const isOpen = dlg.hasAttribute('open');
        const steps = getSteps('main');
        const curStepId = steps[state.stepIndex]?.id;

        if (id === 'add-bot-dialog' && isOpen) {
          if (curStepId === 'welcome' || curStepId === 'open-bot-entry' || curStepId === 'qqa-choose-way') {
            jumpToStepId('choose-add-bot');
          } else {
            syncRootHost(document.getElementById(ROOT_ID));
            scheduleReposition();
          }
        } else if (id === 'apibot-form-dialog' && isOpen) {
          state.saveClickedAt = 0;
          if (['welcome', 'open-bot-entry', 'qqa-choose-way', 'choose-add-bot'].includes(curStepId)) {
            jumpToStepId('fill-model-params');
          } else {
            syncRootHost(document.getElementById(ROOT_ID));
            scheduleReposition();
          }
        } else if (id === 'apibot-form-dialog' && !isOpen) {
          syncRootHost(document.getElementById(ROOT_ID));
          const statusEl = document.getElementById('apibot-form-status');
          const statusText = (statusEl && statusEl.textContent ? statusEl.textContent : '').trim();
          const looksSaved = !statusText || statusText.includes('保存中') || statusText.includes('成功');
          // 仅在点击「创建/保存」后成功关闭弹窗时才推进到首句测试，保存失败后手动关窗不误跳
          if (curStepId === 'fill-model-params' && state.saveClickedAt > 0 && Date.now() - state.saveClickedAt < 15000 && looksSaved) {
            state.saveClickedAt = 0;
            jumpToStepId('send-first-test');
          } else {
            state.saveClickedAt = 0;
            scheduleReposition();
          }
        } else {
          syncRootHost(document.getElementById(ROOT_ID));
          scheduleReposition();
        }
      }
    });

    watchIds.forEach((id) => {
      const el = document.getElementById(id);
      if (el) {
        state.dialogObserver.observe(el, { attributes: true, attributeFilter: ['open'] });
      }
    });

    document.addEventListener('click', (e) => {
      if (!state.active) return;
      if (e.target && e.target.closest) {
        if (e.target.closest('#apibot-form-save')) {
          state.saveClickedAt = Date.now();
        } else if (e.target.closest('#apibot-form-dialog .dialog-head button, #apibot-form-dialog form[method="dialog"] button')) {
          state.saveClickedAt = 0;
        }
      }
    }, true);
  }

  function bindGlobalListeners() {
    if (!state.keyHandler) {
      state.keyHandler = (e) => {
        if (!state.active) return;
        const tag = (e.target && e.target.tagName) || '';
        const isTyping = tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || e.target?.isContentEditable;
        if (e.key === 'Escape') {
          if (getTopModalDialog()) {
            return; // 让用户先关闭当前业务弹窗，不误关引导
          }
          e.preventDefault();
          e.stopPropagation();
          stop('skipped');
        } else if (!isTyping && e.key === 'ArrowRight') {
          e.preventDefault();
          next();
        } else if (!isTyping && e.key === 'ArrowLeft') {
          e.preventDefault();
          prev();
        }
      };
      window.addEventListener('keydown', state.keyHandler, true);
    }
    if (!state.resizeHandler) {
      state.resizeHandler = () => scheduleReposition();
      window.addEventListener('resize', state.resizeHandler);
      window.addEventListener('scroll', state.resizeHandler, true);
    }
  }

  function unbindGlobalListeners() {
    if (state.keyHandler) {
      window.removeEventListener('keydown', state.keyHandler, true);
      state.keyHandler = null;
    }
    if (state.resizeHandler) {
      window.removeEventListener('resize', state.resizeHandler);
      window.removeEventListener('scroll', state.resizeHandler, true);
      state.resizeHandler = null;
    }
    if (state.rafId) {
      cancelAnimationFrame(state.rafId);
      state.rafId = 0;
    }
  }

  function startTour(kind, options) {
    const opts = options || {};
    const targetKind = kind === 'collab' ? 'collab' : 'main';
    if (targetKind === 'collab' ? !isCollabReady() : !isHomeReady()) return false;
    if (opts.track === 'general' || opts.track === 'qqagent') {
      saveTrack(opts.track);
    }
    state.active = true;
    state.tourKind = targetKind;
    state.stepIndex = 0;
    state.isReplay = Boolean(opts.replay);
    state.lastGeo = null;
    installModalLayerGuards();
    const root = ensureRoot();
    if (root._obRefs && root._obRefs.card) {
      root._obRefs.card.classList.add('is-entering');
    }
    root.classList.remove('hidden');
    syncRootHost(root);
    bindGlobalListeners();
    observeBotDialogs();
    renderStep();
    const card = root._obRefs ? root._obRefs.card : root.querySelector('.ac-ob-card');
    if (card && !getTopModalDialog()) {
      card.focus({ preventScroll: true });
    }
    return true;
  }

  function start(options) {
    return startTour('main', options);
  }

  function startCollab(options) {
    return startTour('collab', options);
  }

  function stop(reason) {
    if (!state.active) return;
    const finishedKind = state.tourKind;
    const wasReplay = state.isReplay;
    state.active = false;
    state.lastGeo = null;
    restoreInspectorState();
    const root = document.getElementById(ROOT_ID);
    if (root) {
      demoteFromTopLayer(root);
      root.classList.add('hidden');
      if (root.parentElement !== document.body && document.body) {
        document.body.appendChild(root);
      }
    }
    unbindGlobalListeners();
    if (!wasReplay || reason === 'completed') {
      writeStorage(finishedKind, reason === 'completed' ? 'completed' : 'skipped');
    }
  }

  function next() {
    if (!state.active) return;
    const steps = getSteps(state.tourKind);
    if (state.stepIndex >= steps.length - 1) {
      stop('completed');
      return;
    }
    state.stepIndex += 1;
    renderStep();
  }

  function prev() {
    if (!state.active || state.stepIndex <= 0) return;
    state.stepIndex -= 1;
    renderStep();
  }

  // The short tour is presentation-only. Jumping never submits, downloads or starts a model.
  const chapters = {
    chat: { name:'聊天', rail:'recent', intro:'从聊天开始', summary:'在 AI 里建一个助手。导入喜欢的角色，或让助手参考电脑里的文档。', steps:[
      ['新建第一个助手','打开 AI，点「新建助手」。选一个能用的模型，给助手起名并保存。','回到消息列表，点它的名字发一句「你好」。没接模型可以先去算力页。','#apibot-create'],
      ['拖入酒馆角色卡','在 AI 打开「酒馆角色」，拖入或点选 V2 / V3 角色卡。PNG 原图不超过 32 MB，JSON 文件不超过 24 MB。','看一眼角色名和开场白，选好本机模型再聊天。勾选「同时导入世界书」可以带上背景设定。','#workspace-apibots [data-open-characters]'],
      ['让助手参考本地文档','切到记忆，打开「本地知识库」。新建一个库，加入文件或文件夹。','勾选本机模型组或自己的协作室。在「离线检索测试」输入问题，看看能否找到原文。','#lkb-toggle-create:enabled,.mh-kb'],
    ]},
    collab: { name:'协作室', rail:'collab', intro:'把任务交给团队', summary:'让助手梳理目标，交给成员分工、执行和检查。你可以随时补充要求。', steps:[
      ['先选好搭档','新建或打开一间协作室，从「成员与模型」选一个主控，再加执行成员。','主控安排工作，执行成员负责动手。需要复核时，再加一位审查成员。','#collab-settings-roster,#collab-toggle-ins,#pa-bind-lead-btn,#collab-topbar'],
      ['说清结果，再开始协作','切到「工作流」，写下目标和验收要求，点「开始协作」。','例如「整理本周记录，按日期列出待办」。执行中想改这一单，就用「补充意见」。','#collab-prompt,[data-room-channel="workflow"]'],
      ['睡前把后续任务排好','第一单运行时，写好下一单，点「+ 排队」。每个独立任务各排一次。','回到队列核对顺序。电脑要保持开机、联网、不休眠。遇到需要确认的操作，任务会等你处理。','#collab-enqueue-btn,#cb-work-hint,#collab-prompt'],
    ]},
    comfy: { name:'创作室', rail:'comfy', intro:'把一句话变成图', summary:'在创作台用电脑上的模型画图。喜欢的效果可以保存成工作流，下次直接用。', steps:[
      ['连上电脑里的 ComfyUI','在创作台点「启动 ComfyUI」。如果没有启动按钮，从「工具 → 设置」检查路径或地址。','保存后点刷新，等状态变成在线。如果用手机，请先在电脑上登录相同账号并启动服务。','[data-cs-offline],#cs-comfy-act-btn,.cs-tools summary'],
      ['写一句话，出第一张图','从「推荐基底」选一个适合电脑的模型。第一次先部署，已有工作流可直接进工作台。','选「一句话出图」，写「清晨的海边，一座白色灯塔」，检查画面尺寸后点生成。','#cs-direct-pos,[data-cs-setup="write"],#cs-tab-catalog'],
      ['用 LoRA 换画风','LoRA 是给模型加的风格或角色。先打开「LoRA 角色库」，选和当前模型匹配的款式。','回工作台点「高级 → LoRA」加入它，从较低强度开始试。采样器等选项在「参数」中。','#cs-tab-loras'],
    ]},
    compute: { name:'算力', rail:'compute', intro:'看懂电脑能跑什么', summary:'在算力中枢找模型、看磁盘、分配显存。启动本地模型后，就能拿它建聊天助手。', steps:[
      ['找到合适的模型','在「模型库」添加本地目录或重新扫描，也能直接下载模型。','先看磁盘空间，选能装进显存的模型。在「框架设置」指定启动程序。','[data-ch-tab="engines"]'],
      ['启动模型，建聊天 Bot','在模型库点「+ 建实例」，再去控制台点「启动」。等状态在线，就可以点「创建 Bot」。','只有一个可用模型时，总览也有快捷入口。用完回控制台，找到同一行点停止。','[data-ch-fl-start],[data-ch-fl-stop],[data-ch-tab="fleet"]'],
      ['给聊天和出图留空间','回到总览，找到「显存模式」。平时选平衡，准备出图就选创作优先。','显存快满时，先等正在执行的任务结束，再停掉不用的模型。仍然不够就减小图片尺寸。','.ch-profile-bar'],
    ]},
  };
  const topics=Object.keys(chapters);
  let shortTour=null, highlighted=null, jumpVersion=0, highlightTimer;
  const railButton=key=>document.querySelector('.v6-rail-btn[data-key="'+key+'"]');
  const isOnScreen=el=>el?.isConnected && el.getClientRects().length && getComputedStyle(el).visibility!=='hidden';
  function clearMarker(){
    clearTimeout(highlightTimer);
    highlighted?.classList.remove('ux-guide-highlight');
    highlighted=null;
    document.getElementById('ac-guide-return')?.remove();
  }
  function markGuideTarget(el){
    if(!isOnScreen(el))return;
    highlighted=el;
    el.classList.add('ux-guide-highlight');
  }
  function dismissGuide(status='skipped'){
    jumpVersion++;
    clearMarker();
    if(!shortTour)return;
    const {dlg,mode,focus}=shortTour;
    shortTour=null;
    if(mode==='quick' && !isDone('main'))writeStorage('main',status);
    if(dlg.open)dlg.close();
    dlg.remove();
    if(focus?.isConnected && mode!=='quick')focus.focus({preventScroll:true});
  }
  async function visitGuideTarget(topic,index){
    dismissGuide();
    const version=jumpVersion;
    const chapter=chapters[topic];
    const room=topic==='collab';
    const mobileStudio=topic==='comfy' && (window.ACStudioAccount?.shouldUse?.() || window.ACStudioAccount?.ready?.());
    const key=topic==='chat'?(index===2?'memory':'apibots'):chapter.rail;
    const workspace=()=>document.getElementById('workspace-'+key);
    const selectTab=el=>{
      if(!el)return;
      el.setAttribute('data-guide-jump','');
      try{ el.click(); }finally{el.removeAttribute('data-guide-jump');}
    };
    try{
      if(!isOnScreen(workspace()) || mobileStudio){
        if(!room && window.AgentChatCollab?.isOpen())window.AgentChatCollab.close({immediate:true,fromPopstate:true});
        if(topic!=='comfy' && window.AgentChatComfyStudio?.isOpen())window.AgentChatComfyStudio.close();
        if(topic!=='compute' && isOnScreen(document.getElementById('workspace-compute')))window.AgentChatComputeHub?.close();
        if(mobileStudio)window.ACStudioAccount.open();
        else if(topic==='chat')window.AgentChatUX?.view(key);
        else if(railButton(key))railButton(key).click();
        else if(room)await window.AgentChatCollab?.open();
        else if(topic==='comfy')await window.AgentChatComfyStudio?.open();
        else window.AgentChatComputeHub?.open();
      }
      let prepared=false, found;
      for(let i=0;i<35 && !mobileStudio;i++){
        if(version!==jumpVersion)return;
        const host=workspace();
        if(isOnScreen(host)){
          const tab = topic==='compute' ? '[data-ch-tab="'+['engines','fleet','overview'][index]+'"]'
            : room && index>0 ? '[data-room-channel="workflow"]'
            : topic==='chat' && index===2 ? '[data-mh="kb"]' : '';
          const button=tab && host.querySelector(tab);
          if(button && !prepared){
            prepared=true;
            if(button.getAttribute('aria-pressed')!=='true' && button.getAttribute('aria-selected')!=='true' && !button.classList.contains('active'))selectTab(button);
          }
          found=chapter.steps[index][3].split(',').map(sel=>host.querySelector(sel)).find(isOnScreen);
          // The library redraws once when the index arrives. Wait for its final button.
          if(found && (!tab||prepared) && !found.matches('.mh-kb'))break;
        }
        await new Promise(r=>setTimeout(r,60));
      }
      if(version!==jumpVersion)return;
      if(found){
        found.scrollIntoView({block:'center',inline:'nearest'});
        markGuideTarget(found);
      }
      const back=document.createElement('button');
      back.id='ac-guide-return';back.type='button';back.className='ux-action';
      back.textContent=found||mobileStudio?'继续指南':'入口暂不可用 · 返回指南';
      const box=found?.getBoundingClientRect();
      if(box && box.top<130 && box.bottom>60){back.style.top='auto';back.style.bottom='max(18px,env(safe-area-inset-bottom))';}
      back.onclick=()=>openGuide(topic,index);
      document.body.appendChild(back);
      highlightTimer=setTimeout(clearMarker,8000);
    }catch{
      if(version===jumpVersion)openGuide(topic,index,'页面暂时打不开，请检查连接后再试。');
    }
  }
  function openGuide(mode='chat',index=0,notice=''){
    if(!topics.includes(mode) && mode!=='quick')return;
    const quick=mode==='quick';
    if(state.active)stop('skipped');
    const focus=shortTour?.focus||document.activeElement;
    dismissGuide();
    const dlg=document.createElement('dialog');
    dlg.id='ac-start-guide';
    dlg.setAttribute('aria-labelledby','ux-guide-title');
    dlg.classList.toggle('ux-quick',quick);
    document.body.appendChild(dlg);
    shortTour={dlg,mode,focus};
    function draw(){
      clearMarker();
      const chapter=chapters[quick?topics[index]:mode];
      const count=quick?topics.length:chapter.steps.length;
      const [title,body,tip]=quick?[chapter.intro,chapter.summary,'']:chapter.steps[index];
      dlg.dataset.topic=mode;
      dlg.dataset.step=String(index);
      dlg.innerHTML=`
        <header><span>${quick?'30 秒认路':'新手指南'}　${index+1} / ${count}</span>
          <button type="button" class="ux-secondary" data-tour="close">${quick?'跳过':'关闭'}</button></header>
        <nav aria-label="指南章节">${topics.map((id,i)=>`<button type="button" data-section="${id}" aria-pressed="${quick?i===index:id===mode}">${chapters[id].name}</button>`).join('')}</nav>
        ${quick?'':`<div class="ux-steps" aria-label="选择步骤">${chapter.steps.map(([t],i)=>`<button type="button" data-step-index="${i}" aria-label="第 ${i+1} 步，${t}" aria-current="${i===index?'step':'false'}">${i+1}</button>`).join('')}</div>`}
        <div aria-live="polite"><h2 id="ux-guide-title">${title}</h2><p>${body}</p>
          ${tip?`<p class="ux-guide-tip">${tip}</p>`:''}</div>
        ${notice?'<p role="status"></p>':''}
        <footer>${index?'<button type="button" class="ux-secondary" data-tour="prev">上一步</button>':''}
          ${quick?'':'<button type="button" class="ux-secondary" data-tour="go">带我去这里</button>'}
          <button type="button" class="ux-action" data-tour="next">${index+1<count?'下一步':quick?'开始使用':'完成'}</button></footer>
        ${quick?'':`<details><summary>30 秒认路与进阶教程</summary><div>
          <button type="button" data-tour="quick">30 秒认路</button>
          <button type="button" data-tour="general">接入模型</button>
          <button type="button" data-tour="qqagent">QQ 助手</button>
          <button type="button" data-tour="more">协作详解</button></div></details>`}`;
      if(notice)dlg.querySelector('[role=status]').textContent=notice;
      if(quick)markGuideTarget(railButton(chapter.rail));
      dlg.scrollTop=0;
    }
    dlg.addEventListener('click',e=>{
      const btn=e.target.closest('button');
      if(!btn)return;
      const {section,stepIndex,tour}=btn.dataset;
      notice='';
      if(section){
        if(quick)index=topics.indexOf(section);
        else{mode=shortTour.mode=section;index=0;}
      }else if(stepIndex!=null)index=Number(stepIndex);
      else if(tour==='prev')index--;
      else if(tour==='next'){
        if(++index>=(quick?topics.length:chapters[mode].steps.length))return dismissGuide('completed');
      }else if(tour==='close')return dismissGuide();
      else if(tour==='go')return void visitGuideTarget(mode,index);
      else if(tour==='quick')return openGuide('quick');
      else{
        dismissGuide();
        if(tour==='more'){
          if(!isCollabReady())window.AgentChatCollab?.open();
          requestAnimationFrame(()=>startCollab({replay:true}));
        }else start({replay:true,track:tour});
        return;
      }
      draw();
      const selector=section?'[data-section="'+section+'"]':stepIndex!=null?'[data-step-index="'+stepIndex+'"]':'[data-tour="'+tour+'"]';
      (dlg.querySelector(selector)||dlg.querySelector('[data-tour=next]')).focus({preventScroll:true});
    });
    dlg.addEventListener('cancel',e=>{e.preventDefault();dismissGuide();});
    dlg.addEventListener('close',()=>{if(shortTour?.dlg===dlg)dismissGuide();});
    draw();
    if(quick){
      dlg.show();
      focus?.focus?.({preventScroll:true});
    }else dlg.showModal();
  }
  document.addEventListener('click',e=>{
    const btn=e.target.closest?.('[data-ux-guide]');
    if(btn)openGuide(btn.dataset.uxGuide);
  });
  document.addEventListener('pointerdown',e=>{
    if(shortTour?.mode==='quick' && !shortTour.dlg.contains(e.target))dismissGuide();
  },true);
  document.addEventListener('keydown',e=>{
    if(shortTour?.mode==='quick' && e.key==='Escape')dismissGuide();
  });

  function bindReplayButtons() {
    const sideBtn = document.getElementById('onboarding-open');
    if (sideBtn && !sideBtn.dataset.obBound) {
      sideBtn.dataset.obBound = '1';
      sideBtn.addEventListener('click', () => {
        openGuide();
      });
    }
    const menuBtn = document.getElementById('onboarding-menu-open');
    if (menuBtn && !menuBtn.dataset.obBound) {
      menuBtn.dataset.obBound = '1';
      menuBtn.addEventListener('click', () => {
        const menu = document.getElementById('tabs-overflow-menu');
        if (menu) menu.classList.add('hidden');
        openGuide();
      });
    }
    const settingsBtn = document.getElementById('settings-onboarding');
    if (settingsBtn && !settingsBtn.dataset.obBound) {
      settingsBtn.dataset.obBound = '1';
      settingsBtn.addEventListener('click', () => {
        const dlg = document.getElementById('settings-dialog-appearance')
          || settingsBtn.closest('dialog');
        if (dlg && typeof dlg.close === 'function' && dlg.open) {
          dlg.close();
        }
        setTimeout(() => openGuide(), 80);
      });
    }
    const collabBtn = document.getElementById('collab-onboarding-btn');
    if (collabBtn && !collabBtn.dataset.obBound) {
      collabBtn.dataset.obBound = '1';
      collabBtn.addEventListener('click', () => {
        startCollab({ replay: true });
      });
    }
  }

  function consumeTourUrlParams() {
    try {
      const params = new URLSearchParams(window.location.search || '');
      const tourParam = params.get('tour');
      const resetParam = params.get('resetTour');
      const shouldForce = resetParam === '1' || resetParam === 'true'
        || tourParam === '1' || tourParam === 'true'
        || tourParam === 'general' || tourParam === 'qqagent';
      if (!shouldForce) return;
      reset('main');
      if (resetParam === '1' || resetParam === 'true') {
        reset('collab');
      }
      state.urlForcePending = true;
      state.urlForceTrack = (tourParam === 'qqagent' || tourParam === 'general') ? tourParam : null;
    } catch {}
  }

  function maybeAutoStart() {
    bindReplayButtons();
    if (state.active) return;
    if (!isHomeReady()) return;
    if (state.urlForcePending) {
      state.urlForcePending = false;
      state.autoTriggered = true;
      const track = state.urlForceTrack;
      state.urlForceTrack = null;
      requestAnimationFrame(() => {
        if (!state.active && isHomeReady()) {
          start({ replay: false, ...(track ? { track } : {}) });
        }
      });
      return;
    }
    if (state.autoTriggered) return;
    if (isDone('main')) return;
    state.autoTriggered = true;
    setTimeout(() => {
      if (!state.active && !shortTour && isHomeReady() && !isDone('main') &&
          !document.querySelector('dialog[open]') && !document.activeElement?.matches('input,textarea,[contenteditable=true]')) {
        openGuide('quick');
      }
    }, 450);
  }

  function maybeAutoStartCollab() {
    // Keep the public hook for loaded workspaces. Detailed tours now require a click.
    bindReplayButtons();
  }

  function init() {
    ensureStyles();
    installModalLayerGuards();
    bindReplayButtons();
    if (!state.initialized) {
      state.initialized = true;
      consumeTourUrlParams();
      window.addEventListener('agent-chat-login', () => {
        maybeAutoStart();
      });
      const home = document.getElementById('home');
      if (home && typeof MutationObserver !== 'undefined') {
        state.observer = new MutationObserver(() => {
          maybeAutoStart();
        });
        state.observer.observe(home, { attributes: true, attributeFilter: ['class'] });
      }
    }
    maybeAutoStart();
  }

  window.__agentChatTourReset = (opts) => {
    reset('main');
    reset('collab');
    state.autoTriggered = false;
    state.collabAutoTriggered = false;
    return start({ replay: false, ...(opts || {}) });
  };

  window.AgentChatOnboarding = {
    version: BUILD_TAG,
    init,
    start: (opts) => start({ replay: true, ...(opts || {}) }),
    startGeneral: () => start({ replay: true, track: 'general' }),
    startQQAgent: () => start({ replay: true, track: 'qqagent' }),
    startCollab: () => startCollab({ replay: true }),
    setTrack: switchTrack,
    syncModalLayers: syncAllModalLayers,
    onLogin: maybeAutoStart,
    maybeAutoStartCollab,
    next,
    prev,
    quick: () => openGuide('quick'),
    guide: (topic) => openGuide(topic),
    help: () => openGuide(),
    close: () => {dismissGuide();stop('skipped');},
    reset: () => reset('main'),
    resetCollab: () => reset('collab'),
    forceRestart: (opts) => window.__agentChatTourReset(opts),
    isDone: () => isDone('main'),
    isCollabDone: () => isDone('collab')
  };

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
})();
