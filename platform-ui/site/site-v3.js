// Agent Chat 3.0 官网交互与图示脚本（platform-ui/site/site-v3.js）
(() => {
  'use strict';

  function escHtml(value) {
    return String(value ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  function prefersReducedMotion() {
    try {
      return window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    } catch {
      return false;
    }
  }

  // ==================== 主题切换 ====================
  function setTheme(theme) {
    const t = theme === 'light' ? 'light' : 'dark';
    document.documentElement.dataset.theme = t;
    const metaTheme = document.querySelector('meta[name="theme-color"]');
    if (metaTheme) metaTheme.setAttribute('content', t === 'dark' ? '#161616' : '#F8F8F8');
    try { localStorage.setItem('agent-chat-site-theme', t); } catch {}
    drawAll();
  }

  try {
    const saved = localStorage.getItem('agent-chat-site-theme');
    if (saved === 'light' || saved === 'dark') {
      document.documentElement.dataset.theme = saved;
    }
  } catch {}

  document.getElementById('theme-btn')?.addEventListener('click', () => {
    setTheme(document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark');
  });

  // 平台下载 Tab 切换（Windows / Android / macOS）
  document.querySelectorAll('.dl-tabs button').forEach((btn) => {
    btn.addEventListener('click', () => {
      document.querySelectorAll('.dl-tabs button').forEach((x) => x.setAttribute('aria-selected', String(x === btn)));
      document.querySelectorAll('.dl-pane').forEach((p) => p.classList.toggle('on', p.id === `p-${btn.dataset.p}`));
    });
  });

  document.querySelectorAll('a[href="#dl-mac-card"]').forEach((link) => {
    link.addEventListener('click', () => {
      document.querySelector('.dl-tabs button[data-p="mac"]')?.click();
    });
  });

  // ==================== 实机截图自然放大跟随 + 深浅切换 + 高清灯箱 ====================
  function openLightboxForContainer(container) {
    if (!container) return;
    const darkImg = container.querySelector('img.shot-d');
    const lightImg = container.querySelector('img.shot-l');
    const singleImg = container.querySelector('img');
    const darkSrc = darkImg?.src || '';
    const lightSrc = lightImg?.src || '';
    const canSwitch = Boolean(darkSrc && lightSrc && darkSrc !== lightSrc);

    const containerPreset = container.dataset.previewTheme;
    const pageTheme = document.documentElement.dataset.theme === 'light' ? 'light' : 'dark';
    let curTheme = (containerPreset === 'dark' || containerPreset === 'light') ? containerPreset : pageTheme;
    let is1x1 = false;

    const titleText = container.querySelector('.bar-label, .shot-hud-title')?.textContent?.trim()
      || singleImg?.alt
      || '实机界面预览';

    const prevOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';

    const layer = document.createElement('div');
    layer.className = 'site-lightbox';
    layer.setAttribute('role', 'dialog');
    layer.setAttribute('aria-modal', 'true');
    layer.setAttribute('aria-label', titleText);

    layer.innerHTML = `
      <div class="lb-bar">
        <span class="lb-title">${escHtml(titleText)}</span>
        <div class="lb-actions">
          ${canSwitch ? `
            <button type="button" class="mini-pill" data-lb-theme="dark">深色实机</button>
            <button type="button" class="mini-pill" data-lb-theme="light">浅色实机</button>
          ` : ''}
          <button type="button" class="mini-pill" data-lb-zoom>1:1 原图</button>
          <button type="button" class="mini-pill" data-lb-close>关闭 (Esc)</button>
        </div>
      </div>
      <div class="lb-stage">
        <img alt="${escHtml(titleText)}">
      </div>
    `;

    const stage = layer.querySelector('.lb-stage');
    const imgEl = layer.querySelector('.lb-stage img');
    const zoomBtn = layer.querySelector('[data-lb-zoom]');

    function syncImage() {
      const targetSrc = canSwitch
        ? (curTheme === 'light' ? lightSrc : darkSrc)
        : (singleImg?.currentSrc || singleImg?.src || '');
      imgEl.src = targetSrc;
      imgEl.alt = (curTheme === 'light' ? lightImg?.alt : darkImg?.alt) || titleText;
      layer.querySelectorAll('[data-lb-theme]').forEach((btn) => {
        const active = btn.dataset.lbTheme === curTheme;
        btn.classList.toggle('is-on', active);
        btn.setAttribute('aria-pressed', String(active));
      });
    }

    function toggleZoom() {
      is1x1 = !is1x1;
      stage.classList.toggle('is-1x1', is1x1);
      zoomBtn.classList.toggle('is-on', is1x1);
      zoomBtn.textContent = is1x1 ? '适应屏幕' : '1:1 原图';
    }

    function close() {
      document.removeEventListener('keydown', onKeyDown);
      document.body.style.overflow = prevOverflow;
      layer.remove();
    }

    function onKeyDown(e) {
      if (e.key === 'Escape') close();
    }

    layer.querySelectorAll('[data-lb-theme]').forEach((btn) => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        curTheme = btn.dataset.lbTheme;
        syncImage();
      });
    });

    zoomBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      toggleZoom();
    });

    layer.querySelector('[data-lb-close]').addEventListener('click', (e) => {
      e.stopPropagation();
      close();
    });

    imgEl.addEventListener('click', (e) => {
      e.stopPropagation();
      toggleZoom();
    });

    stage.addEventListener('click', (e) => {
      if (e.target === stage) close();
    });

    syncImage();
    document.addEventListener('keydown', onKeyDown);
    document.body.appendChild(layer);
    layer.querySelector('[data-lb-close]')?.focus();
  }

  function initShotZoomAndControls() {
    document.querySelectorAll('[data-zoom-host]').forEach((host) => {
      host.addEventListener('pointermove', (e) => {
        if (e.pointerType !== 'mouse' || prefersReducedMotion()) return;
        const rect = host.getBoundingClientRect();
        if (!rect.width || !rect.height) return;
        const rx = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
        const ry = Math.max(0, Math.min(1, (e.clientY - rect.top) / rect.height));
        const zx = 35 + rx * 30;
        const zy = 35 + ry * 30;
        host.style.setProperty('--zx', `${zx.toFixed(1)}%`);
        host.style.setProperty('--zy', `${zy.toFixed(1)}%`);
      });

      host.addEventListener('pointerleave', () => {
        host.style.setProperty('--zx', '50%');
        host.style.setProperty('--zy', '50%');
      });

      host.querySelectorAll('img').forEach((img) => {
        img.addEventListener('click', () => {
          const wrap = host.closest('.frame, .shotcard') || host;
          openLightboxForContainer(wrap);
        });
      });
    });

    document.querySelectorAll('[data-preview-target][data-preview-theme]').forEach((btn) => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        const selector = btn.dataset.previewTarget;
        const mode = btn.dataset.previewTheme;
        const target = selector ? document.querySelector(selector) : null;
        if (!target) return;
        if (mode === 'auto') target.removeAttribute('data-preview-theme');
        else target.dataset.previewTheme = mode;
        document.querySelectorAll(`[data-preview-target="${selector}"]`).forEach((b) => {
          const active = b === btn;
          b.classList.toggle('is-on', active);
          b.setAttribute('aria-pressed', String(active));
        });
      });
    });

    document.querySelectorAll('[data-open-lightbox]').forEach((btn) => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        const target = document.querySelector(btn.dataset.openLightbox);
        openLightboxForContainer(target);
      });
    });
  }

  // ==================== 滴定管进度条（支持动态阶段百分比） ====================
  let currentBurettePct = 72;

  function drawBurette(pct = currentBurettePct) {
    currentBurettePct = Math.max(0, Math.min(100, Number(pct) || 0));
    const el = document.getElementById('burette');
    if (!el) return;
    const W = 300;
    const H = 22;
    const fillColor = currentBurettePct >= 100 ? 'var(--good)' : 'var(--sky)';
    let s = `<svg viewBox="0 0 ${W} ${H}" preserveAspectRatio="none" aria-hidden="true"><rect x="0" y="0" width="${W}" height="6" rx="3" fill="var(--card)"/><rect x="0" y="0" width="${W * currentBurettePct / 100}" height="6" rx="3" fill="${fillColor}"/>`;
    for (let p = 0; p <= 100; p += 2) {
      const x = Math.min(W - 0.5, Math.max(0.5, W * p / 100));
      s += `<line x1="${x}" x2="${x}" y1="9" y2="${p % 10 ? 13 : 17}" stroke="var(--fg3)" stroke-width="1" opacity="${p % 10 ? 0.45 : 0.9}"/>`;
    }
    [[18], [65], [88]].forEach(([p]) => {
      s += `<line x1="${W * p / 100}" x2="${W * p / 100}" y1="0" y2="6" stroke="var(--panel)" stroke-width="2"/>`;
    });
    el.innerHTML = `${s}</svg>`;
  }

  // ==================== Hero 示例协作室互动沙盒 ====================
  function initDemoRoom() {
    const msgsEl = document.getElementById('demo-msgs');
    const formEl = document.getElementById('demo-composer');
    const inputEl = document.getElementById('demo-input');
    const roundEl = document.getElementById('rx-round');
    const pctEl = document.getElementById('rx-pct');
    const resetBtn = document.getElementById('demo-reset');
    if (!msgsEl || !formEl || !inputEl) return;

    const initialMsgsHtml = msgsEl.innerHTML;
    let replyTimer = null;

    const STAGES = {
      plan: {
        pct: 22,
        round: '第 1 轮 · 主控拆分任务',
        html: `
          <div class="msg me"><time>14:02</time><p class="bub"><span class="at">@主控</span> 登录老是超时，修一下，改完换个模型审。</p></div>
          <div class="msg f-claude"><span class="chip-el f-claude" aria-hidden="true">Cl</span><div><h6><b>主控</b><span class="ai-tag">AI</span><time>14:02</time></h6><p class="bub">锁定 <code>auth/retry.js</code> 与超时阈值配置，准备指派 <span class="at">@Codex</span> 修改并由 <span class="at">@DeepSeek</span> 跨模型审查。</p></div></div>
        `,
      },
      exec: {
        pct: 54,
        round: '第 1 轮 · Codex 修改并跑单测',
        html: `
          <div class="msg me"><time>14:02</time><p class="bub"><span class="at">@主控</span> 登录老是超时，修一下，改完换个模型审。</p></div>
          <div class="msg f-claude"><span class="chip-el f-claude" aria-hidden="true">Cl</span><div><h6><b>主控</b><span class="ai-tag">AI</span><time>14:02</time></h6><p class="bub">拆成两步：<span class="at">@Codex</span> 改代码，<span class="at">@DeepSeek</span> 审查。</p></div></div>
          <div class="msg f-codex"><span class="chip-el f-codex" aria-hidden="true">Cx</span><div><h6><b>Codex</b><span class="ai-tag">AI</span><time>14:09</time></h6><p class="bub">已调整重试退避策略，单测 12/12 通过<span class="ev m">实测</span></p></div></div>
        `,
      },
      review: {
        pct: 72,
        round: '返工 1 轮 · 点击阶段切换进度',
        html: initialMsgsHtml,
      },
      done: {
        pct: 100,
        round: 'PASS · 跨模型互审定稿',
        html: `
          <div class="msg me"><time>14:02</time><p class="bub"><span class="at">@主控</span> 登录老是超时，修一下，改完换个模型审。</p></div>
          <div class="msg f-codex"><span class="chip-el f-codex" aria-hidden="true">Cx</span><div><h6><b>Codex</b><span class="ai-tag">AI</span><time>14:12</time></h6><p class="bub">弱网限速重试已补测，14/14 全部通过<span class="ev m">实测</span></p></div></div>
          <div class="msg f-deepseek"><span class="chip-el f-deepseek" aria-hidden="true">Ds</span><div><h6><b>DeepSeek</b><span class="ai-tag">AI</span><time>14:13</time></h6><p class="bub">不同厂商复审通过，点亮互审绿标 PASS<span class="ev m">实测</span></p></div></div>
        `,
      },
    };

    const ORDER = ['plan', 'exec', 'review', 'done'];

    function setStage(stageKey, updateMsgs = true) {
      const cfg = STAGES[stageKey] || STAGES.review;
      const targetIdx = ORDER.indexOf(stageKey);
      document.querySelectorAll('.rx-step[data-stage]').forEach((btn) => {
        const idx = ORDER.indexOf(btn.dataset.stage);
        const isCurrent = btn.dataset.stage === stageKey;
        btn.classList.toggle('on', idx <= targetIdx);
        btn.classList.toggle('off', idx > targetIdx);
        btn.classList.toggle('current', isCurrent);
        btn.setAttribute('aria-pressed', String(isCurrent));
      });
      if (roundEl) roundEl.textContent = cfg.round;
      if (pctEl) pctEl.textContent = `${cfg.pct}%`;
      drawBurette(cfg.pct);
      if (updateMsgs) {
        clearTimeout(replyTimer);
        msgsEl.innerHTML = cfg.html;
        msgsEl.scrollTop = msgsEl.scrollHeight;
      }
      if (resetBtn) resetBtn.hidden = stageKey === 'review' && msgsEl.innerHTML === initialMsgsHtml;
    }

    document.querySelectorAll('.rx-step[data-stage]').forEach((btn) => {
      btn.addEventListener('click', () => setStage(btn.dataset.stage, true));
    });

    document.querySelectorAll('.room-h .chip-btn[data-mention]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const mention = btn.dataset.mention || '';
        if (!inputEl.value.includes(mention.trim())) {
          inputEl.value = `${mention}${inputEl.value}`.trimStart();
        }
        inputEl.focus();
      });
    });

    function appendDemoMessage(text) {
      const clean = text.trim();
      if (!clean) return;
      clearTimeout(replyTimer);
      if (resetBtn) resetBtn.hidden = false;

      const typingDot = msgsEl.querySelector('.dots')?.closest('.msg');
      if (typingDot) typingDot.remove();

      const now = new Date();
      const hhmm = `${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}`;
      const highlighted = escHtml(clean).replace(/(@[\w\u4e00-\u9fa5]+)/g, '<span class="at">$1</span>');
      msgsEl.insertAdjacentHTML('beforeend', `<div class="msg me"><time>${hhmm}</time><p class="bub">${highlighted}</p></div>`);
      msgsEl.scrollTop = msgsEl.scrollHeight;

      const lower = clean.toLowerCase();
      let reply = {
        fam: 'f-claude',
        code: 'Cl',
        who: '主控',
        html: `已收到指派，已拆分改前快照与回归任务<span class="ev e">推算</span>`,
        nextStage: 'exec',
      };
      if (/通过|定稿|pass|deepseek/i.test(lower)) {
        reply = {
          fam: 'f-deepseek',
          code: 'Ds',
          who: 'DeepSeek',
          html: `复审命令输出核验无误，异构互审 PASS，进度已推进至 100%<span class="ev m">实测</span>`,
          nextStage: 'done',
        };
      } else if (/codex|弱网|测试/i.test(lower)) {
        reply = {
          fam: 'f-codex',
          code: 'Cx',
          who: 'Codex',
          html: `已补充弱网退避重试单测 <code>retry-net.test</code>，14/14 全部通过<span class="ev m">实测</span>`,
          nextStage: 'review',
          pctOverride: 88,
        };
      }

      replyTimer = setTimeout(() => {
        msgsEl.insertAdjacentHTML(
          'beforeend',
          `<div class="msg ${reply.fam}"><span class="chip-el ${reply.fam}" aria-hidden="true">${reply.code}</span><div><h6><b>${reply.who}</b><span class="ai-tag">AI</span><time>${hhmm}</time></h6><p class="bub">${reply.html}</p></div></div>`,
        );
        msgsEl.scrollTop = msgsEl.scrollHeight;
        setStage(reply.nextStage, false);
        if (reply.pctOverride) {
          drawBurette(reply.pctOverride);
          if (pctEl) pctEl.textContent = `${reply.pctOverride}%`;
          if (roundEl) roundEl.textContent = '补测通过 · 等 DeepSeek 终审';
        }
        if (resetBtn) resetBtn.hidden = false;
      }, 420);
    }

    formEl.addEventListener('submit', (e) => {
      e.preventDefault();
      const val = inputEl.value.trim();
      if (!val) {
        inputEl.focus();
        return;
      }
      inputEl.value = '';
      appendDemoMessage(val);
    });

    document.querySelectorAll('.demo-quick .quick-pill').forEach((pill) => {
      pill.addEventListener('click', () => {
        const cmd = pill.dataset.cmd || '';
        if (cmd === '__reset__') {
          setStage('review', true);
          inputEl.value = '';
          return;
        }
        inputEl.value = '';
        appendDemoMessage(cmd);
      });
    });
  }

  // ==================== 模型周期表点击详情 ====================
  function initPeriodicTable() {
    const detail = document.getElementById('pt-detail');
    if (!detail) return;

    const MODELS = {
      claude: {
        name: 'Claude Code',
        tag: '01 · CLI 原生接管',
        desc: '擅长需求规划、跨模块架构拆解、长上下文代码审校与精细文档编排。',
        how: '在本机安装 Claude CLI 后，工作台自动发现并绑定工作目录；支持与 Codex / DeepSeek 跨厂互审。',
        role: '推荐分工：主控架构师 / 独立审查官',
      },
      codex: {
        name: 'Codex',
        tag: '02 · CLI + 额度监控',
        desc: '擅长密集编码实现、单元测试修复与终端工具执行，内置 5 小时与本周剩余额度曲线追踪。',
        how: '扫描本机 Codex CLI 后免传源码到云端，在本地 Git Worktree 沙箱内安全修改文件。',
        role: '推荐分工：强执行师 / 补测手',
      },
      deepseek: {
        name: 'DeepSeek',
        tag: '03 · API / 本地伴侣双通道',
        desc: '高性价比推理与代码复核，同时支持在日常聊天 / 记忆星网 / DeepSeek Harness 会话导入中联动。',
        how: '填入 DeepSeek API Key 或自动探测本机 DeepSeek Harness 数据目录即可零迁移接入。',
        role: '推荐分工：跨模型互审员 / 日常 AI 伙伴',
      },
      gemini: {
        name: 'Gemini',
        tag: '04 · 多模态与长窗口',
        desc: '支持界面截图视觉走查、长文档上下文梳理及多视角方案并行提案。',
        how: '兼容 Gemini CLI 与标准 API 接入，可按文件边界参与多 Agent 分工汇总。',
        role: '推荐分工：多视角提案 / 视觉走查',
      },
      glm: {
        name: 'GLM（智谱）',
        tag: '05 · OpenAI 兼容 / ZCode',
        desc: '中文语义与工程细节表现稳定，适合日常中文群聊响应、总结与低成本并行分片任务。',
        how: '通过智谱 API Key 或 ZCode CLI 接入，直接在「用量」面板按日归集调用开销。',
        role: '推荐分工：中文文档 / 群聊辅助 Bot',
      },
      kimi: {
        name: 'Kimi（月之暗面）',
        tag: '06 · 长文本检索分析',
        desc: '针对超长日志、整份规格说明书与跨仓库上下文综述场景表现出色。',
        how: '填写 Moonshot API 地址与密钥后立即可用，支持与其余厂商混编进同一协作室。',
        role: '推荐分工：长日志研判 / 资料梳理',
      },
      qwen: {
        name: 'Qwen（通义千问）',
        tag: '07 · DashScope / 本机部署',
        desc: '既能走云端百炼接口，也适配本机 Ollama / vLLM 等本地推理服务实现零云端泄露。',
        how: '支持填本机回环地址（如 127.0.0.1），聊天记录与海马体记忆 100% 留在本机硬盘。',
        role: '推荐分工：本机离线 Bot / 轻量任务',
      },
      custom: {
        name: '自定义 API / 本机模型',
        tag: '08 · OpenAI / Anthropic 兼容协议',
        desc: '任何自建网关、中转站、Ollama 或本地 3 姐妹 Bot 均可直接接进同一列表与协作流。',
        how: '在「AI → 新建」填入 Base URL、模型名与密钥即可与主流 CLI 混合编排、记入统一账本。',
        role: '推荐分工：自由混编 / 私有化部署',
      },
    };

    let openKey = '';

    document.querySelectorAll('.pt .el-btn[data-model]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const key = btn.dataset.model || '';
        const info = MODELS[key];
        if (!info) return;

        if (openKey === key && !detail.hidden) {
          openKey = '';
          detail.hidden = true;
          document.querySelectorAll('.pt .el').forEach((li) => li.classList.remove('is-active'));
          document.querySelectorAll('.pt .el-btn').forEach((b) => b.setAttribute('aria-pressed', 'false'));
          return;
        }

        openKey = key;
        document.querySelectorAll('.pt .el-btn').forEach((b) => {
          const on = b === btn;
          b.setAttribute('aria-pressed', String(on));
          b.closest('.el')?.classList.toggle('is-active', on);
        });

        detail.innerHTML = `
          <div class="pt-detail-main">
            <h3>${escHtml(info.name)} <span class="chip">${escHtml(info.tag)}</span></h3>
            <p>${escHtml(info.desc)} ${escHtml(info.how)}</p>
            <div class="pt-detail-meta">
              <span class="chip">${escHtml(info.role)}</span>
            </div>
          </div>
          <div class="pt-detail-actions">
            <a class="btn primary" href="/app">在工作台接入</a>
            <a class="btn" href="/start">看上手步骤</a>
          </div>
        `;
        detail.hidden = false;
      });
    });
  }

  // ==================== 「聊天」示例列表交互 ====================
  function initConvoDemo() {
    const searchInput = document.getElementById('cv-search-input');
    const kbdBtn = document.getElementById('cv-kbd');
    const tabs = document.querySelectorAll('.cv-tabs button[data-filter]');
    const items = Array.from(document.querySelectorAll('.card.convo .cv'));
    const emptyEl = document.getElementById('cv-empty');
    const previewEl = document.getElementById('cv-preview');
    if (!items.length || !previewEl) return;

    let activeFilter = 'all';

    const PREVIEWS = {
      'login-fix': '当前选中：<b>修登录超时</b> · DeepSeek 正在做跨模型弱网复审，含 3 条未读进展。',
      partner: '当前选中：<b>开发搭档</b> · 好友协同已开启，只同步脱敏摘要与约定接口。',
      'code-bot': '当前选中：<b>代码助手</b> · 本地 API Bot 在线，可直接在群里 @ 它来干活。',
      official: '当前选中：<b>Agent Chat 官方群 (59989018)</b> · 交流 3.0 模板配置与版本更新。',
    };

    function renderPreview(activeCv) {
      const id = activeCv?.dataset.id || 'login-fix';
      previewEl.innerHTML = `<span>${PREVIEWS[id] || '点击上方任意会话切换预览。'}</span><a href="/app">打开工作台真实对话 →</a>`;
    }

    function applyFilter() {
      const q = (searchInput?.value || '').trim().toLowerCase();
      let visible = 0;
      items.forEach((cv) => {
        const kind = cv.dataset.kind || '';
        const unread = Number(cv.dataset.unread || 0);
        const matchTab = activeFilter === 'all'
          || (activeFilter === 'unread' && unread > 0)
          || activeFilter === kind;
        const matchText = !q || cv.textContent.toLowerCase().includes(q);
        const show = matchTab && matchText;
        cv.hidden = !show;
        if (show) visible += 1;
      });
      if (emptyEl) emptyEl.hidden = visible > 0;
    }

    tabs.forEach((tab) => {
      tab.addEventListener('click', () => {
        activeFilter = tab.dataset.filter || 'all';
        tabs.forEach((t) => {
          const on = t === tab;
          t.classList.toggle('on', on);
          t.setAttribute('aria-selected', String(on));
        });
        applyFilter();
      });
    });

    searchInput?.addEventListener('input', applyFilter);

    kbdBtn?.addEventListener('click', () => {
      searchInput?.focus();
    });

    document.addEventListener('keydown', (e) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') {
        const tag = document.activeElement?.tagName;
        if (tag && ['INPUT', 'TEXTAREA', 'SELECT'].includes(tag) && document.activeElement !== searchInput) return;
        e.preventDefault();
        searchInput?.scrollIntoView({ behavior: prefersReducedMotion() ? 'auto' : 'smooth', block: 'center' });
        searchInput?.focus();
      }
    });

    function selectConvo(cv) {
      items.forEach((x) => x.classList.toggle('on', x === cv));
      cv.dataset.unread = '0';
      const badge = cv.querySelector('.badge');
      if (badge) badge.hidden = true;
      renderPreview(cv);
    }

    items.forEach((cv) => {
      cv.addEventListener('click', () => selectConvo(cv));
      cv.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          selectConvo(cv);
        }
      });
    });

    renderPreview(items.find((x) => x.classList.contains('on')) || items[0]);
  }

  // ==================== 功能 6 格导览 + 记忆星网「点一颗看原文」 ====================
  const STAR_NOTES = [
    { theme: '协作规范', when: '昨天', text: '前端改动带 .min.js 时务必同步重构建并更新引用版本号。' },
    { theme: '架构决策', when: '2 天前', text: '执行与审查默认强制分属不同模型厂商，防止自审放水。' },
    { theme: '安全底线', when: '3 天前', text: '凭证、SSH 私钥与完整账本只留在宿主电脑，中继仅传递摘要。' },
    { theme: '本地偏好', when: '本周', text: '默认深色采用无炫光 Ink-Black #161616，拒绝霓虹玻璃感。' },
    { theme: '排障经验', when: '12/05', text: '登录弱网超时需验证 15 秒重试退避与令牌刷新互斥锁。' },
    { theme: '记忆锚点', when: '刚刚', text: '主控规划后按文件边界锁区，避免多成员改爆同一份样式表。' },
    { theme: '用量提醒', when: '12/04', text: 'Codex 5 小时剩余额度低于 20% 时在顶部亮黄提示并切流。' },
    { theme: '测试口令', when: '12/03', text: '汇报写 [实测] 必须附带真实命令与输出，推算与未做不得混淆。' },
    { theme: '桌面体验', when: '12/02', text: '工作区打开时保持主视线不被侧栏挤压，支持快捷键直达。' },
  ];

  let activeStarIdx = 5;

  function drawFigs() {
    const fq = document.getElementById('fig-quota');
    if (fq) {
      const q = 62;
      const warn = 20;
      const x0 = 8;
      const x1 = 192;
      const X = (p) => x0 + (x1 - x0) * p / 100;
      let s = `<rect x="${x0}" y="24" width="${x1 - x0}" height="14" rx="7" fill="var(--card)"/><rect x="${x0}" y="24" width="${X(q) - x0}" height="14" rx="7" fill="var(--s2)"/>`;
      for (let p = 0; p <= 100; p += 5) {
        s += `<line x1="${X(p)}" x2="${X(p)}" y1="44" y2="${p % 25 ? 48 : 52}" stroke="var(--fg3)" opacity="${p % 25 ? 0.45 : 0.9}"/>`;
      }
      s += `<line x1="${X(warn)}" x2="${X(warn)}" y1="18" y2="44" stroke="var(--warn)" stroke-dasharray="2 2"/><text x="${X(warn) + 4}" y="15">提醒线 20%</text>`;
      s += `<text x="${X(q)}" y="66" text-anchor="middle" style="fill:var(--fg)">剩 ${q}%</text><text x="${x1}" y="66" text-anchor="end">100</text><text x="${x0}" y="66">0</text>`;
      fq.innerHTML = s;
    }

    const fsEl = document.getElementById('fig-stars');
    if (fsEl) {
      const C = [[38, 38], [62, 26], [76, 46], [52, 56]];
      const D = [[128, 22], [148, 34], [140, 54], [164, 48], [178, 30]];
      const ALL = [...C, ...D];
      let t = '<ellipse cx="100" cy="38" rx="94" ry="34" fill="none" stroke="var(--fg3)" opacity=".35"/><ellipse cx="100" cy="38" rx="94" ry="10" fill="none" stroke="var(--fg3)" opacity=".2"/>';
      for (let a = 0; a < 360; a += 15) {
        const r = a * Math.PI / 180;
        t += `<line x1="${100 + Math.cos(r) * 94}" y1="${38 + Math.sin(r) * 34}" x2="${100 + Math.cos(r) * 98}" y2="${38 + Math.sin(r) * 36}" stroke="var(--fg3)" opacity=".5"/>`;
      }
      t += `<polyline points="${C.map((p) => p.join(',')).join(' ')}" fill="none" stroke="var(--f-claude)" stroke-width="1" opacity=".55"/>`;
      t += `<polyline points="${D.map((p) => p.join(',')).join(' ')}" fill="none" stroke="var(--f-codex)" stroke-width="1" opacity=".55"/>`;
      ALL.forEach((p, idx) => {
        const col = idx < C.length ? 'var(--f-claude)' : 'var(--f-codex)';
        const active = idx === activeStarIdx;
        t += `<circle class="star-dot" data-star="${idx}" cx="${p[0]}" cy="${p[1]}" r="${active ? 3.8 : 2.8}" fill="${col}" opacity="${active ? 1 : 0.72}" tabindex="0" role="button" aria-label="查看第 ${idx + 1} 条记忆"/>`;
        t += `<circle class="star-dot" data-star="${idx}" cx="${p[0]}" cy="${p[1]}" r="8" fill="transparent"/>`;
      });
      const sel = ALL[activeStarIdx] || ALL[5];
      t += `<g id="star-reticle" transform="translate(${sel[0]}, ${sel[1]})"><circle cx="0" cy="0" r="7" fill="none" stroke="var(--sky)" stroke-width="1.2"/><path d="M0 -11v5M0 6v5M-11 0h5M6 0h5" stroke="var(--sky)" stroke-width="1.2"/></g>`;
      t += '<text x="100" y="12" text-anchor="middle">点一颗看原文</text>';
      fsEl.innerHTML = t;

      const readout = document.getElementById('star-readout');
      function pickStar(idx) {
        activeStarIdx = idx;
        const pt = ALL[idx];
        const note = STAR_NOTES[idx];
        const reticle = fsEl.querySelector('#star-reticle');
        if (reticle && pt) reticle.setAttribute('transform', `translate(${pt[0]}, ${pt[1]})`);
        fsEl.querySelectorAll('.star-dot[role="button"]').forEach((c) => {
          const on = Number(c.dataset.star) === idx;
          c.setAttribute('r', on ? '3.8' : '2.8');
          c.setAttribute('opacity', on ? '1' : '0.72');
        });
        if (readout && note) {
          readout.innerHTML = `<b>${escHtml(note.theme)} · ${escHtml(note.when)}</b>${escHtml(note.text)}`;
        }
      }

      fsEl.querySelectorAll('.star-dot').forEach((dot) => {
        dot.addEventListener('click', (e) => {
          e.stopPropagation();
          pickStar(Number(dot.dataset.star));
        });
        dot.addEventListener('mouseenter', () => {
          pickStar(Number(dot.dataset.star));
        });
        dot.addEventListener('keydown', (e) => {
          if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault();
            e.stopPropagation();
            pickStar(Number(dot.dataset.star));
          }
        });
      });

      if (readout) {
        readout.addEventListener('click', (e) => e.stopPropagation());
      }
      pickStar(activeStarIdx);
    }
  }

  function initFeatureCards() {
    document.querySelectorAll('.grid3 .feat[data-target]').forEach((card) => {
      function go() {
        const target = document.querySelector(card.dataset.target);
        if (!target) return;
        target.scrollIntoView({ behavior: prefersReducedMotion() ? 'auto' : 'smooth', block: 'center' });
        const pulseTarget = target.matches('.card, .frame, .shotcard')
          ? target
          : (target.querySelector('.card, .shotcard') || target);
        pulseTarget.classList.remove('section-pulse');
        void pulseTarget.offsetWidth;
        pulseTarget.classList.add('section-pulse');
        setTimeout(() => pulseTarget.classList.remove('section-pulse'), 1150);
      }

      card.addEventListener('click', (e) => {
        if (e.target.closest('#fig-stars, #star-readout')) return;
        go();
      });
      card.addEventListener('keydown', (e) => {
        if ((e.key === 'Enter' || e.key === ' ') && e.target === card) {
          e.preventDefault();
          go();
        }
      });
    });
  }

  // ==================== 「可信度」证据抽屉 + 分歧拍板真实决策 ====================
  function initTrustDemo() {
    document.querySelectorAll('#trust .claim-btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        const expanded = btn.getAttribute('aria-expanded') === 'true';
        btn.setAttribute('aria-expanded', String(!expanded));
        const detail = btn.parentElement?.querySelector('.claim-detail');
        if (detail) detail.hidden = expanded;
      });
    });

    const diffBox = document.getElementById('trust-diff');
    const heading = document.getElementById('diff-heading');
    const resultEl = document.getElementById('diff-result');
    const resetBtn = document.getElementById('diff-reset');
    const passBadge = document.getElementById('trust-pass-badge');
    if (!diffBox || !resultEl) return;

    const optA = diffBox.querySelector('[data-opt="A"]');
    const optB = diffBox.querySelector('[data-opt="B"]');
    const decisionBtns = diffBox.querySelectorAll('.act [data-decision]');

    function applyDecision(choice) {
      optA?.classList.remove('chosen', 'dimmed');
      optB?.classList.remove('chosen', 'dimmed');
      diffBox.classList.remove('decided');
      decisionBtns.forEach((b) => b.classList.toggle('is-picked', b.dataset.decision === choice));

      if (choice === 'reset') {
        if (heading) heading.textContent = '1 处分歧，等你拍板';
        if (passBadge) {
          passBadge.textContent = 'PASS · 待拍板';
          passBadge.classList.remove('is-pending');
        }
        resultEl.hidden = true;
        resultEl.textContent = '';
        if (resetBtn) resetBtn.hidden = true;
        return;
      }

      if (resetBtn) resetBtn.hidden = false;

      if (choice === 'A') {
        diffBox.classList.add('decided');
        optA?.classList.add('chosen');
        optB?.classList.add('dimmed');
        if (heading) heading.textContent = '已拍板：采用 Codex 方案 A';
        if (passBadge) {
          passBadge.textContent = 'PASS · 方案 A 定稿';
          passBadge.classList.remove('is-pending');
        }
        resultEl.textContent = '已记录拍板结果：采用 30 秒超时阈值，已自动写入定稿快照，等待收尾。';
        resultEl.hidden = false;
      } else if (choice === 'B') {
        diffBox.classList.add('decided');
        optB?.classList.add('chosen');
        optA?.classList.add('dimmed');
        if (heading) heading.textContent = '已拍板：采用 Claude 方案 B';
        if (passBadge) {
          passBadge.textContent = 'PASS · 方案 B 定稿';
          passBadge.classList.remove('is-pending');
        }
        resultEl.textContent = '已记录拍板结果：保持 15 秒并加 1 次退避重试，已自动通知 Codex 补写测试。';
        resultEl.hidden = false;
      } else if (choice === 'rethink') {
        if (heading) heading.textContent = '已打回主控：等待多模型二次论证';
        if (passBadge) {
          passBadge.textContent = '主控复议中';
          passBadge.classList.add('is-pending');
        }
        resultEl.textContent = '已要求主控结合线上弱网 95 分位延迟重算推荐方案，稍后重新呈报对比卡。';
        resultEl.hidden = false;
      }
    }

    decisionBtns.forEach((btn) => {
      btn.addEventListener('click', () => applyDecision(btn.dataset.decision));
    });
  }

  // ==================== 用量图表、图例筛选与指标卡联动 ====================
  const TOOLS = [['Claude Code', '--s1'], ['Codex', '--s2'], ['DeepSeek', '--s3'], ['Gemini', '--s4']];
  const DAYS = ['11/23', '11/24', '11/25', '11/26', '11/27', '11/28', '11/29', '11/30', '12/01', '12/02', '12/03', '12/04', '12/05', '12/06'];
  const DATA = DAYS.map((_, i) => [28 + (i * 7) % 23, 34 + (i * 11) % 29, 12 + (i * 5) % 13, 6 + (i * 3) % 9]);
  const QUOTA = [100, 94, 88, 81, 77, 70, 66, 62];
  const QDAYS = ['11/30', '12/01', '12/02', '12/03', '12/04', '12/05', '12/06 08:00', '12/06 18:00'];

  let activeToolIdx = null;
  let activeMetric = '';

  function renderBarsTable() {
    const barsTable = document.getElementById('bars-table');
    if (!barsTable) return;
    const cols = activeToolIdx === null
      ? TOOLS.map(([n], idx) => ({ name: n, idx }))
      : [{ name: TOOLS[activeToolIdx][0], idx: activeToolIdx }];
    barsTable.innerHTML = `<table class="vtable"><thead><tr><th>日期</th>${cols.map((c) => `<th>${c.name}</th>`).join('')}<th>合计</th></tr></thead><tbody>${DATA.map((r, i) => {
      const sum = cols.reduce((acc, c) => acc + r[c.idx], 0);
      return `<tr><td>${DAYS[i]}</td>${cols.map((c) => `<td>${r[c.idx]}</td>`).join('')}<td>${sum}</td></tr>`;
    }).join('')}</tbody></table>`;
  }

  function renderLegend() {
    const lg = document.getElementById('lg');
    if (!lg) return;
    lg.innerHTML = TOOLS.map(([n, v], idx) => {
      const cls = activeToolIdx === null ? '' : (activeToolIdx === idx ? 'is-active' : 'is-muted');
      const pressed = activeToolIdx === idx ? 'true' : 'false';
      return `<button type="button" class="${cls}" data-tool="${idx}" aria-pressed="${pressed}"><i style="background:var(${v})"></i>${n}</button>`;
    }).join('');
    lg.querySelectorAll('button[data-tool]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const idx = Number(btn.dataset.tool);
        activeToolIdx = activeToolIdx === idx ? null : idx;
        renderLegend();
        renderBarsTable();
        drawBars();
      });
    });
  }

  document.querySelectorAll('#usage .seg button').forEach((b) => {
    b.addEventListener('click', () => {
      document.querySelectorAll('#usage .seg button').forEach((x) => x.setAttribute('aria-pressed', String(x === b)));
      const table = b.dataset.v === 'table';
      const bars = document.getElementById('bars');
      const barsTable = document.getElementById('bars-table');
      if (bars) bars.hidden = table;
      if (barsTable) barsTable.hidden = !table;
    });
  });

  function initUsageTiles() {
    const noteEl = document.getElementById('usage-note');
    const latestTotal = DATA[DATA.length - 1].reduce((a, b) => a + b, 0);
    const NOTES = {
      codex5h: '提醒：Codex 5 小时窗口已低于 20% 预警线，建议将日常轻量任务分流给 DeepSeek 或本机模型。',
      codexWeek: '本周 Codex 额度已用 38%（剩 62%），可结合下方剩余额度折线观察消耗斜率。',
      today: `最近统计日（${DAYS[DAYS.length - 1]}）示例合计 ${latestTotal} 次调用，点击图例可筛选单个工具柱状对比。`,
      collab: '本周共完成 23 轮多模型协作，每次独立审查与定稿均可溯源。',
    };
    const defaultNote = '示意数据：点击上方指标卡或工具图例可筛选联动，工作台内实时读取本地账本。';

    document.querySelectorAll('#usage .tile[data-metric]').forEach((tile) => {
      tile.addEventListener('click', () => {
        const metric = tile.dataset.metric || '';
        activeMetric = activeMetric === metric ? '' : metric;
        document.querySelectorAll('#usage .tile[data-metric]').forEach((t) => {
          const on = t.dataset.metric === activeMetric;
          t.classList.toggle('is-active', on);
          t.setAttribute('aria-pressed', String(on));
        });
        if (noteEl) noteEl.textContent = NOTES[activeMetric] || defaultNote;
        drawLine();
      });
    });
  }

  function tipAt(host, html, x, y) {
    let t = host.querySelector('.tip');
    if (!t) { t = document.createElement('div'); t.className = 'tip'; host.appendChild(t); }
    t.innerHTML = html;
    t.style.opacity = '1';
    const w = host.clientWidth || 320;
    t.style.left = `${Math.min(Math.max(0, x - 70), w - 150)}px`;
    t.style.top = `${y - t.offsetHeight - 10}px`;
  }
  function hideTip(host) { const t = host.querySelector('.tip'); if (t) t.style.opacity = '0'; }

  function drawBars() {
    const host = document.getElementById('bars');
    if (!host) return;
    const W = 520;
    const H = 150;
    const pl = 26;
    const pr = 70;
    const pb = 18;
    const pt = 6;
    const max = activeToolIdx === null ? 120 : 70;
    const bw = (W - pl - pr) / DAYS.length;
    const barW = Math.min(16, bw - 8);
    const y = (v) => pt + (H - pt - pb) * (1 - Math.min(max, v) / max);
    const ticks = activeToolIdx === null ? [0, 40, 80, 120] : [0, 25, 50, 70];
    let s = `<svg viewBox="0 0 ${W} ${H}" role="img" aria-label="每天调用次数，按工具堆叠；点击图例可筛选单个工具">`;
    ticks.forEach((g) => {
      s += `<line x1="${pl}" x2="${W - pr}" y1="${y(g)}" y2="${y(g)}" stroke="var(--grid)"/><text x="${pl - 6}" y="${y(g) + 3.5}" font-size="10" text-anchor="end" fill="var(--fg3)">${g}</text>`;
    });

    DATA.forEach((row, i) => {
      const x = pl + i * bw + (bw - barW) / 2;
      let acc = 0;
      let lastY = Infinity;
      const drawIndices = activeToolIdx === null ? [0, 1, 2, 3] : [activeToolIdx];
      drawIndices.forEach((k, pos) => {
        const v = row[k];
        const y0 = y(acc);
        const y1 = y(acc + v);
        acc += v;
        const h = Math.max(0, y0 - y1 - 2);
        if (pos === drawIndices.length - 1) {
          const r = 4;
          s += `<path d="M${x} ${y1 + h} V${y1 + r} Q${x} ${y1} ${x + r} ${y1} H${x + barW - r} Q${x + barW} ${y1} ${x + barW} ${y1 + r} V${y1 + h} Z" fill="var(${TOOLS[k][1]})"/>`;
        } else {
          s += `<rect x="${x}" y="${y1}" width="${barW}" height="${h}" fill="var(${TOOLS[k][1]})"/>`;
        }
        if (i === DATA.length - 1) {
          const ly = Math.min((y0 + y1) / 2 + 3, lastY - 11);
          lastY = ly;
          s += `<text x="${x + barW + 6}" y="${ly}" font-size="10" fill="var(--fg2)">${TOOLS[k][0]}</text>`;
        }
      });
      if (i % 2 === 1) s += `<text x="${x + barW / 2}" y="${H - 4}" font-size="10" text-anchor="middle" fill="var(--fg3)">${DAYS[i]}</text>`;
      s += `<rect class="hit" data-i="${i}" x="${pl + i * bw}" y="${pt}" width="${bw}" height="${H - pt - pb}" fill="transparent"/>`;
    });

    host.innerHTML = `${s}</svg>`;
    host.querySelectorAll('.hit').forEach((r) => {
      r.addEventListener('mouseenter', () => {
        const i = Number(r.dataset.i);
        const row = DATA[i];
        const box = host.getBoundingClientRect();
        const rb = r.getBoundingClientRect();
        r.setAttribute('fill', 'color-mix(in srgb, var(--fg) 6%, transparent)');
        const rows = activeToolIdx === null
          ? TOOLS.map(([n, v], k) => `<div><span><i style="display:inline-block;width:8px;height:8px;border-radius:2px;background:var(${v});margin-right:5px"></i>${n}</span><span>${row[k]}</span></div>`).join('')
          : `<div><span><i style="display:inline-block;width:8px;height:8px;border-radius:2px;background:var(${TOOLS[activeToolIdx][1]});margin-right:5px"></i>${TOOLS[activeToolIdx][0]}</span><span>${row[activeToolIdx]}</span></div>`;
        const total = activeToolIdx === null ? row.reduce((a, b) => a + b, 0) : row[activeToolIdx];
        tipAt(host, `<b>${DAYS[i]} · 共 ${total} 次</b>${rows}`, rb.left - box.left + rb.width / 2, rb.top - box.top + 20);
      });
      r.addEventListener('mouseleave', () => { r.setAttribute('fill', 'transparent'); hideTip(host); });
    });
  }

  function drawLine() {
    const host = document.getElementById('line');
    if (!host) return;
    const W = 520;
    const H = 110;
    const pl = 26;
    const pb = 18;
    const pt = 8;
    const x = (i) => pl + (W - pl - 8) * i / (QUOTA.length - 1);
    const y = (v) => pt + (H - pt - pb) * (1 - v / 100);
    const warnFocus = activeMetric === 'codex5h';
    let s = `<svg viewBox="0 0 ${W} ${H}" role="img" aria-label="Codex 本周剩余额度，从 100% 降到 62%">`;
    [0, 50, 100].forEach((g) => {
      s += `<line x1="${pl}" x2="${W}" y1="${y(g)}" y2="${y(g)}" stroke="var(--grid)"/><text x="${pl - 6}" y="${y(g) + 3.5}" font-size="10" text-anchor="end" fill="var(--fg3)">${g}</text>`;
    });
    s += `<line x1="${pl}" x2="${W}" y1="${y(20)}" y2="${y(20)}" stroke="var(--warn)" stroke-width="${warnFocus ? 1.8 : 1}" stroke-dasharray="3 3" opacity="${warnFocus ? 1 : 0.7}"/><text x="${pl + 4}" y="${y(20) - 5}" font-size="10" fill="${warnFocus ? 'var(--warn)' : 'var(--fg3)'}">20% 提醒线</text>`;
    s += `<polyline fill="none" stroke="var(--s2)" stroke-width="2" stroke-linejoin="round" stroke-linecap="round" points="${QUOTA.map((v, i) => `${x(i)},${y(v)}`).join(' ')}"/>`;
    s += `<circle cx="${x(QUOTA.length - 1)}" cy="${y(QUOTA[QUOTA.length - 1])}" r="4" fill="var(--s2)" stroke="var(--panel)" stroke-width="2"/><text x="${x(QUOTA.length - 1) - 8}" y="${y(QUOTA[QUOTA.length - 1]) - 8}" font-size="11" text-anchor="end" fill="var(--fg)">${QUOTA[QUOTA.length - 1]}%</text>`;
    [0, 3, 7].forEach((i) => {
      s += `<text x="${x(i)}" y="${H - 4}" font-size="10" text-anchor="${i === 0 ? 'start' : i === 7 ? 'end' : 'middle'}" fill="var(--fg3)">${QDAYS[i]}</text>`;
    });
    s += `<line id="xh" y1="${pt}" y2="${H - pb}" stroke="var(--fg3)" stroke-width="1" opacity="0"/><circle id="xd" r="4" fill="var(--s2)" stroke="var(--panel)" stroke-width="2" opacity="0"/><rect id="lhit" x="${pl}" y="0" width="${W - pl}" height="${H}" fill="transparent"/>`;
    host.innerHTML = `${s}</svg>`;
    const svg = host.querySelector('svg');
    const xh = svg.querySelector('#xh');
    const xd = svg.querySelector('#xd');
    svg.querySelector('#lhit').addEventListener('mousemove', (e) => {
      const b = svg.getBoundingClientRect();
      const sx = (e.clientX - b.left) * W / b.width;
      const i = Math.max(0, Math.min(QUOTA.length - 1, Math.round((sx - pl) / ((W - pl - 8) / (QUOTA.length - 1)))));
      xh.setAttribute('x1', x(i));
      xh.setAttribute('x2', x(i));
      xh.setAttribute('opacity', '0.6');
      xd.setAttribute('cx', x(i));
      xd.setAttribute('cy', y(QUOTA[i]));
      xd.setAttribute('opacity', '1');
      tipAt(host, `<b>${QDAYS[i]}</b><div><span>剩余</span><span>${QUOTA[i]}%</span></div>`, x(i) * b.width / W, y(QUOTA[i]) * b.height / H);
    });
    svg.querySelector('#lhit').addEventListener('mouseleave', () => {
      xh.setAttribute('opacity', '0');
      xd.setAttribute('opacity', '0');
      hideTip(host);
    });
  }

  // ==================== 顶部导航 Scroll-Spy 高亮 ====================
  function initScrollSpy() {
    const links = Array.from(document.querySelectorAll('#nav nav a[href^="#"]'));
    if (!links.length) return;
    const sections = links
      .map((a) => ({ a, target: document.querySelector(a.getAttribute('href')) }))
      .filter((item) => item.target);
    if (!sections.length) return;

    let rafId = 0;
    function syncActive() {
      rafId = 0;
      const y = window.scrollY + 120;
      let current = sections[0];
      for (const item of sections) {
        const top = item.target.getBoundingClientRect().top + window.scrollY;
        if (top <= y) current = item;
      }
      links.forEach((a) => a.classList.toggle('active', a === current.a));
    }

    addEventListener('scroll', () => {
      if (!rafId) rafId = requestAnimationFrame(syncActive);
    }, { passive: true });
    syncActive();
  }

  function drawAll() {
    drawBurette();
    drawFigs();
    drawBars();
    drawLine();
  }

  renderLegend();
  renderBarsTable();
  initShotZoomAndControls();
  initDemoRoom();
  initPeriodicTable();
  initConvoDemo();
  initFeatureCards();
  initTrustDemo();
  initUsageTiles();
  initScrollSpy();
  drawAll();
})();
