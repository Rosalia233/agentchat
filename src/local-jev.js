// 本地 Jev 式决策旁路（自沫铃整合版移植，2026-09-22）：包内 llama-server + 0.8B Qwen GGUF，
// 只吐标签答案，不生成正文。主聊天模型不受影响；本模块任何失败都必须让调用方回退旧逻辑。
//
// 移植说明（C3）：
//   · 沫铃原版 1996 行含 18 个闸门角色 / 云端升级通道 / 视觉实例 / 备用实例 —— 本仓首期
//     只搬两个最有价值的角色：emotionGate（词表未命中时补判情绪）+ burstSettleGate
//     （连发防抖「他说完了没」）。架构（grammar 硬约束 + 概率双闸 + 并发限流）原样保留。
//   · 概率口径（原版血泪，别动）：
//     ① 输出用 grammar 硬约束成标签，前缀 token 归属唯一，标签概率才可靠；
//     ② 概率按「标签前缀分组求和」还原分布，并回传前二名对数间隔 margin；
//     ③ 弃权双闸（默认 p≥0.6 且 margin≥1.0），不够就当没判出来，回退旧逻辑；
//   · 提示词形状「一句指令 + few-shot + 待判文本 + 答案:」是唯一拼装入口
//     （buildJevPrompt）—— 以后做 LoRA 蒸馏必须与线上逐字相同，绝不能有第二份实现。
import fs from 'node:fs';
import path from 'node:path';
import { spawn, execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { getConfig, ROOT, DATA_DIR } from './config.js';

const DEFAULT_PORT = 18080;
const DEFAULT_MODEL_REL = 'models/Qwen3.5-0.8B-Q6_K.gguf';
const DEFAULT_EXE_REL = 'runtime/llama/llama-server.exe';
const DEFAULT_MAX_INFLIGHT = 2;
const DEFAULT_MAX_QUEUE = 6;

// ── JEV-DECISIONS 判定台账（2026-09-23 决策树三步路线第一步）─────────────────
// 每次判定追加一行 JSON 到 <DATA_DIR>/jev-decisions.jsonl——决策树/LoRA/P3 校准
// 三条路的共同数据地基。字段刻意精简（一行 <500B），两周几千条不占地方。
// 失败静默（台账绝不能影响判定本身）；超 20MB 轮转（.1 保留一代）。
const DECISIONS_FILE = path.join(DATA_DIR, 'jev-decisions.jsonl');
const DECISIONS_MAX_BYTES = 20 * 1024 * 1024;
let decisionsFd = null;

function noteDecision(role, input, out, senderId = '') {
  try {
    const line = JSON.stringify({
      ts: Date.now(),
      role: String(role || ''),
      // SENDER-ID（2026-10-20 20:10，交接里点名的那一项）：
      //   台账原来只有 input 文本，没有"谁说的"。于是"这人爱连发 / 那人一句话说完"
      //   这种**人的属性**永远学不出来 —— burstSettleGate 只能对所有输入取一个平均值，
      //   实测按人分组预测能到 82.4%，混在一起只剩 55% 左右（等于抛硬币）。
      //   从今天起每条判定带发送者；历史行没有这个字段，分析时按"无主"处理即可。
      ...(senderId ? { senderId: String(senderId).slice(0, 24) } : {}),
      input: String(input || '').replace(/\s+/g, ' ').slice(0, 120),
      label: out?.label || null,
      p: Math.round((Number(out?.p) || 0) * 1000) / 1000,
      margin: Math.round((Number(out?.margin) || 0) * 100) / 100,
      abstain: !!out?.abstain,
      error: out?.error ? String(out.error).slice(0, 60) : null,
      ms: Number(out?.ms) || 0,
      // BURST-MEMO：命中缓存的判定（ms=0）。留着才能在台账里区分"真判定"和"复用"。
      ...(out?.memo ? { memo: true } : {})
    }) + '\n';
    // 轮转：文件超限 → 挪 .1（旧 .1 覆盖掉），重开。append 模式检查用 statSync。
    try {
      const st = fs.statSync(DECISIONS_FILE);
      if (st.size > DECISIONS_MAX_BYTES) {
        if (decisionsFd) { try { decisionsFd.close(); } catch { /* ignore */ } decisionsFd = null; }
        fs.renameSync(DECISIONS_FILE, DECISIONS_FILE + '.1');
      }
    } catch { /* 文件还不存在 */ }
    fs.appendFileSync(DECISIONS_FILE, line, 'utf8');
  } catch { /* 台账失败不影响判定 */ }
}

// ── 并发闸 + 统计 ─────────────────────────────────────────────
// CPU 上最贵的是 prefill：提示词压到 ~100 token 内、在途限流、排队超预算直接弃权。
const stats = new Map();   // role → { n, ms, abstain, err, hit }
let inflight = 0;
const waiters = [];

function noteStat(role, { ms = 0, abstain = false, error = false, hit = false } = {}) {
  const k = String(role || 'anon');
  const s = stats.get(k) || { n: 0, ms: 0, abstain: 0, err: 0, yes: 0 };
  s.n += 1;
  s.ms += Number(ms) || 0;
  if (abstain) s.abstain += 1;
  if (error) s.err += 1;
  if (hit) s.yes += 1;
  stats.set(k, s);
}

export function localJevStats() {
  const out = {};
  for (const [k, s] of stats.entries()) {
    out[k] = { n: s.n, avgMs: s.n ? Math.round(s.ms / s.n) : 0, abstain: s.abstain, error: s.err, positive: s.yes };
  }
  return out;
}

async function acquireSlot() {
  const cfg = getConfig().localJev || {};
  const cap = Math.max(1, Number(cfg.maxInflight) || DEFAULT_MAX_INFLIGHT);
  const maxQueue = Math.max(cap, Number(cfg.maxQueue) || DEFAULT_MAX_QUEUE);
  if (inflight + waiters.length >= maxQueue) return null;   // 太挤：直接弃权，别排队
  if (inflight >= cap) await new Promise((r) => waiters.push(r));
  inflight += 1;
  let done = false;
  return () => {
    if (done) return;
    done = true;
    inflight -= 1;
    const next = waiters.shift();
    if (next) next();
  };
}

// ── 实例管理（只保留 primary；视觉/备用不移植）──────────────────────
const INSTANCES = new Map();
function inst(key = 'primary') {
  if (!INSTANCES.has(key)) INSTANCES.set(key, { proc: null, starting: null, lastError: '', ready: false });
  return INSTANCES.get(key);
}

function absUnderRoot(p) {
  if (!p) return '';
  const s = String(p);
  return path.isAbsolute(s) ? s : path.join(ROOT, s);
}

export function localJevPaths(key = 'primary') {
  const cfg = getConfig().localJev || {};
  const exe = absUnderRoot(cfg.exePath || DEFAULT_EXE_REL);
  const model = absUnderRoot(cfg.modelPath || DEFAULT_MODEL_REL);
  const port = key === 'vision'
    ? (Number(cfg.vision?.port) || 18085)
    : (Number(cfg.port) || DEFAULT_PORT);
  // LAPTOP-JEV（2026-10-06）：host 可由 config.localJev.host 覆盖，默认仍 127.0.0.1。
  // 指到笔记本 192.168.137.1 时，本机 spawn 链路会被 missing-exe 以外的路径跳过——
  //  remote 模式下 ensureLocalJev 只做探活 + reuse，绝不在本机拉起进程。
  const host = cfg.host || '127.0.0.1';
  return { exe, model, port, host, remote: host !== '127.0.0.1', baseUrl: `http://${host}:${port}/v1` };
}

export function localJevAvailable(key = 'primary') {
  const { exe, model } = localJevPaths(key);
  return fs.existsSync(exe) && fs.existsSync(model);
}

export function localJevEnabled() {
  // 自测/CI 一律不走本地模型（config.json 也应写 enabled:false，这里双保险）
  if (process.env.QQ_AGENT_DISABLE_LOCAL_JEV === '1') return false;
  const cfg = getConfig().localJev || {};
  return cfg.enabled === true && localJevAvailable();
}

/** 三个移植角色 + burstJudge 独立开关是否任一在用（在用才值得拉起 llama-server）。 */
export function localJevHasWork() {
  const j = getConfig().localJev || {};
  if (j.enabled !== true) return false;
  const roles = Array.isArray(j.roles) ? j.roles : [];
  // INTIMACY-GATE（2026-10-19）：三档亲密判定也吃这个进程——它默认开着
  // （localJev.intimacyGate.enabled !== false），所以要一并计入"有没有活要干"，
  // 否则哪天用户把 emotionGate 摘掉，这条闸就悄悄退回关键词兜底了。
  const intimacyOn = (j.intimacyGate?.enabled) !== false;
  return roles.includes('emotionGate') || j.burstJudge?.enabled === true || intimacyOn;
}

export function localJevStatus() {
  const { exe, model, port, baseUrl } = localJevPaths();
  const p = inst('primary');
  const j = getConfig().localJev || {};
  return {
    enabled: j.enabled === true,
    available: localJevAvailable(),
    running: !!p.proc && !p.proc.killed,
    ready: p.ready,
    port,
    baseUrl,
    exe,
    model,
    modelFile: path.basename(model),
    exeExists: fs.existsSync(exe),
    modelExists: fs.existsSync(model),
    pid: p.proc?.pid ?? null,
    lastError: p.lastError,
    minConfidence: Number(j.minConfidence ?? 0.6),
    minMargin: Number(j.minMargin ?? 1.0),
    useGrammar: j.useGrammar !== false,
    roles: Array.isArray(j.roles) ? j.roles : [],
    stats: localJevStats()
  };
}

async function probeReady(baseUrl, timeoutMs = 1500) {
  try {
    const res = await fetch(`${baseUrl}/models`, { signal: AbortSignal.timeout(timeoutMs) });
    if (!res.ok) return false;
    const data = await res.json().catch(() => ({}));
    return Array.isArray(data?.data) && data.data.length > 0;
  } catch {
    return false;
  }
}

/** 启动包内 llama-server（幂等）。失败不抛，返回 { ok, reason }。 */
export async function ensureLocalJev({ log = () => {} } = {}) {
  const cfg = getConfig().localJev || {};
  if (process.env.QQ_AGENT_DISABLE_LOCAL_JEV === '1') return { ok: false, reason: 'disabled-by-env' };
  if (cfg.enabled !== true) return { ok: false, reason: 'disabled' };
  const st = inst('primary');
  const { exe, model, port, host, remote, baseUrl } = localJevPaths();
  // REMOTE-MODE（2026-10-06，judge 搬笔记本 4060）：host 非 127.0.0.1 时只探活，
  // 不存在/不在线一律返回失败让上层走 fallback，绝不在本机 spawn（本机 exe/model
  // 路径在此模式下无关紧要，也不检查——笔记本掉线就落 fallbackChannel）。
  if (remote) {
    if (await probeReady(baseUrl, 2500)) {
      st.ready = true; st.lastError = ''; st.baseUrl = baseUrl;
      return { ok: true, reused: true, remote: true, baseUrl };
    }
    st.ready = false; st.lastError = `remote ${baseUrl} unreachable`;
    return { ok: false, reason: st.lastError, remote: true };
  }
  if (!fs.existsSync(exe)) return { ok: false, reason: `missing-exe ${exe}` };
  if (!fs.existsSync(model)) return { ok: false, reason: `missing-model ${model}` };

  // ── SOLO-JEV（2026-09-25，Nono："小模型吃内存很多"）──────────────────────
  // 病灶：三机位各自 ensureLocalJev 时，先起的实例已在 18080 监听；后到的 probeReady
  // 通了就 reuse——但 Windows 上 SO_REUSEADDR 语义宽松，**起跑瞬间撞窗**的两个进程
  // 都能 LISTEN 同一端口，双双常驻（实测 2 × llama-server ≈ 2.1GB）。这台机三机位
  // 共用判定，一份就够。修：起进程前先做"同 exe 的存活进程"扫描（wmic 快照），
  // 发现已有一个 llama-server 且它最终会监听我们的端口 → 直接等它就绪再 reuse。
  // 快照有失败风险（wmic 被阉割/超时）→ 扫描失败就退回旧行为，绝不能因此不启动。
  //
  // SOLE-LOCK（2026-09-30，实测三台同时重启仍双开 llama —— 两个 WS 各 ~970MB）：
  // 上面那道快照有 TOCTOU 竞态：三台**同秒**起来时，各自的 foreignServerExists()
  // 都在对方 spawn 之前执行 → 都判定"没外来" → 都 spawn。快照修不了竞态，
  // 必须加**互斥锁**：用 DATA_DIR 上一级的共享目录建 lock 文件（O_EXCL 原子创建），
  // 抢到的负责 spawn，没抢到的等它监听后 reuse；锁带 pid + 时间戳，进程死了能抢。
  function sharedLockPath() {
    // 三机位的 DATA_DIR 是 <root>/data、<root>/data-2、<root>/data-3 —— 取父目录共享
    try {
      const d = path.dirname(path.resolve(DATA_DIR));
      return path.join(d, `.llama-server-${Number(port) || 18080}.lock`);
    } catch { return null; }
  }
  function readLock() {
    const lp = sharedLockPath();
    if (!lp) return null;
    try {
      const j = JSON.parse(fs.readFileSync(lp, 'utf8'));
      const pid = Number(j?.pid) || 0;
      let alive = false;
      if (pid > 0) {
        try { process.kill(pid, 0); alive = true; } catch { alive = false; }   // 0 信号 = 探活
      }
      return { path: lp, pid, alive, at: Number(j?.at) || 0 };
    } catch { return null; }
  }
  function acquireLock() {
    const lp = sharedLockPath();
    if (!lp) return false;
    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        fs.writeFileSync(lp, JSON.stringify({ pid: process.pid, at: Date.now() }), { flag: 'wx' });   // wx = O_EXCL
        return true;
      } catch {
        const cur = readLock();
        // 锁主已死 → 清掉重抢（一次机会）
        if (cur && cur.pid > 0 && !cur.alive) {
          try { fs.unlinkSync(lp); } catch { /* 别人先清了 */ }
          continue;
        }
        return false;
      }
    }
    return false;
  }
  function releaseLock() {
    const lp = sharedLockPath();
    if (!lp) return;
    try {
      const cur = readLock();
      if (cur && Number(cur.pid) === process.pid) fs.unlinkSync(lp);
    } catch { /* ignore */ }
  }
  async function foreignServerExists() {
    try {
      const { stdout: out } = await promisify(execFile)('powershell.exe', [
        '-NoProfile', '-NonInteractive', '-Command',
        "Get-CimInstance Win32_Process -Filter \"name='llama-server.exe'\" | Select-Object ProcessId,CommandLine | ConvertTo-Json"
      ], { encoding: 'utf8', timeout: 4000, windowsHide: true });
      const j = JSON.parse(out || '[]');
      const arr = Array.isArray(j) ? j : [j];
      // 外来 = 不是本进程拉起的（本进程的 st.proc.pid 是自己人），且命令行带同端口
      const own = st.proc?.pid;
      return arr.some((p) => {
        const pid = Number(p.ProcessId);
        if (pid === process.pid || pid === own) return false;
        const cmd = String(p.CommandLine || '');
        return cmd.includes(`--port ${port}`) || cmd.includes(`--port=${port}`);
      });
    } catch { return false; }   // 扫描失败 = 没证据，退回旧行为
  }
  const solo = cfg.solo !== false;   // 默认开启：同一台机只养一份 llama-server
  if (solo) {
    // 已有别人家的 llama-server 在（比如另一机位先拉起的）→ 不再 spawn，等它就绪
    for (let i = 0; i < 12; i++) {
      if (await probeReady(baseUrl, 1200)) {
        // 2026-09-25：/models 通 ≠ 权重热。对方 llama-server 刚 spawn 时（mmap
        // 冷页，实测首批 4.5-4.8s），reuser 探通就放行 → 自己首批判定照样全灭。
        // reuse 前也打一发小补全，慢就等它热（最多 3 轮）再放行。
        for (let w = 0; w < 3; w++) {
          const warm = await fetch(`${baseUrl}/completion`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ prompt: '示例：\n【触发】a\n【群里最近】b:xx c:yy\n答：', max_tokens: 3, temperature: 0 }),
            signal: AbortSignal.timeout(5000)
          }).catch(() => null);
          if (warm) break;
          await new Promise((r) => setTimeout(r, 1500));
        }
        st.ready = true;
        st.lastError = '';
        return { ok: true, reused: true, baseUrl };
      }
      const foreign = await foreignServerExists();
      if (!foreign && i >= 2) break;   // 没有外来进程且探不通 → 自己起（等 2 轮防起跑竞态）
      if (!foreign) break;
      await new Promise((r) => setTimeout(r, 1000));   // 有外来进程：等它起完
    }
  } else if (await probeReady(baseUrl)) {
    st.ready = true;
    st.lastError = '';
    return { ok: true, reused: true, baseUrl };
  }
  if (st.starting) return st.starting;

  // SOLE-LOCK：只有抢到锁的进程负责 spawn；没抢到的等它监听后 reuse。
  // 锁在 spawn 前获取、进程退出时释放（下面 st.proc.on('exit') 里）。
  if (solo && !st.holdsLock) {
    if (!acquireLock()) {
      for (let i = 0; i < 40; i++) {
        if (await probeReady(baseUrl, 1200)) {
          st.ready = true;
          st.lastError = '';
          return { ok: true, reused: true, baseUrl };
        }
        const cur = readLock();
        if (!cur || !cur.alive) break;   // 锁主没了 → 自己抢
        await new Promise((r) => setTimeout(r, 500));
      }
      if (!acquireLock()) return { ok: false, reason: 'sole-lock-contended' };
    }
    st.holdsLock = true;
  }

  st.starting = (async () => {
    try {
      if (st.proc && st.proc.exitCode == null) {
        try { st.proc.kill(); } catch { /* ignore */ }
        st.proc = null;
      }
      // JEV-DIET 参数精简（2026-09-25）：
      //   · ctx-size 4096→2048：判定提示词 ~100 token + few-shot，2048 绰绰有余；
      //     KV cache 减半（Q6_K 0.8B 下 4096≈200MB → 2048≈100MB）
      //   · parallel 仍取 maxInflight（默认 2）——判定并发本来就限 2，开多了白占 KV
      //   · --mlock 不加：让 OS 自己换页，空闲时工作集能被压出去（配合 EmptyWorkingSet）
      //   · --no-mmap 不加：mmap 让多实例共享同一份权重文件的物理页（三机位共用时更省）
      // 2026-09-25 并发放宽：--parallel 2 + 三机位共享 → 同一瞬时第 3 个判定
      // 必须排队等槽位。实测 6 并发时 --parallel 2 的尾部排队 1-1.4s，叠加冷
      // prefill 直接触发各闸超时。0.8B 下 parallel 4 只多占 ~100MB KV（2048
      // ctx），却消掉排队尾巴；仍保留上限 4 防失控。
      //
      // MEM-DIET（2026-09-30，Nono："这个是什么东西为什么一直吃我那么多内存和cpu占用"
      // —— 实测 llama-server PrivateBytes 9.5GB / WS 6.7GB / CPU 111%）：
      //   账本：权重 774MB + KV 384MB(48KB/token×2048×4) + logits
      //   n_ctx_total(8192) × n_vocab(150k) × 4B ≈ 4.7GB ← **内存大头是 logits**。
      //   Qwen3.5 的词表 150k 太肥，logits 按"总上下文×全词表"预分配——判定器只
      //   吐 16 token 标签，绝不需要 parallel 4 的规格。改：
      //     · parallel 4→2：logits/KV 全减半（三机位瞬时第 3 个判定排队 1s，可接受）
      //     · ctx-size 2048→1024：判定 prompt ~150 token，1024 富余，KV/logits 再减半
      //   合计：9.5GB → 约 2.2GB。
      //   · gpuLayers 变成死配置：this runtime 是**纯 CPU 构建**（目录下没有任何
      //     cuda/vulkan ggml 后端 dll），-ngl 传了也无效。2080 Ti 11GB 空着的原因。
      //   CPU 111% 是纯 CPU 推理 0.8B × 每小时 800+ 轮判定的正常代价；GPU 方案要
      //   换 CUDA/Vulkan 构建的 llama-server（另行下载），不强推。
      const parallel = Math.max(1, Math.min(4, Number(cfg.maxInflight) || 2));
      const nPredict = Math.max(8, Number(cfg.maxTokens) || 16);
      const args = [
        '--model', model,
        '--host', '127.0.0.1',
        '--port', String(port),
        '--ctx-size', String(Number(cfg.ctxSize) || 1024),
        '--parallel', String(parallel),
        '--n-predict', String(nPredict),
        '--no-warmup'
      ];
      if (Number(cfg.gpuLayers) > 0) args.push('-ngl', String(Number(cfg.gpuLayers)));
      log(`[localJev] llama-server :${port} <- ${path.basename(model)} (parallel=${parallel}, solo=${solo})`);
      st.proc = spawn(exe, args, {
        cwd: path.dirname(exe),
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
        // CUDA-RUNTIME（2026-10-03）：llama-cuda 构建缺 cudart/cublas DLL——
        // 复用 bonsai-worker.ps1 同款方案：把 torch 自带的 CUDA 12 运行时
        // 前插到 PATH（纯 CPU 构建不受影响；CUDA 构建靠它起得来）。
        env: { ...process.env, PATH: 'D:\\Program Files\\Python311\\Lib\\site-packages\\torch\\lib;' + (process.env.PATH || '') }
      });
      st.lastError = '';
      st.ready = false;
      st.proc.stdout?.on('data', () => { /* quiet */ });
      st.proc.stderr?.on('data', (buf) => {
        const s = String(buf || '');
        if (/error|failed|exception/i.test(s)) st.lastError = s.trim().slice(0, 300);
      });
      st.proc.on('exit', (code, signal) => {
        st.proc = null;
        st.ready = false;
        releaseLock();   // SOLE-LOCK：锁主死了 / 退了 → 让给别人
        st.holdsLock = false;
        if (code != null && code !== 0) st.lastError = `llama-server exit ${code}`;
        else if (signal) st.lastError = `llama-server signal ${signal}`;
        log(`[localJev] llama-server exit code=${code} signal=${signal}`);
      });
      st.proc.on('error', (error) => {
        st.proc = null;
        st.ready = false;
        releaseLock();   // spawn 失败也放锁，别把三台一起卡死
        st.holdsLock = false;
        st.lastError = String(error?.message ?? error);
        log(`[localJev] spawn fail: ${st.lastError}`);
      });

      for (let i = 0; i < 40; i++) {
        if (await probeReady(baseUrl, 1200)) {
          st.ready = true;
          st.lastError = '';
          // /v1/models 通了不等于权重进了内存：打一发极小补全把权重页进来，
          // 第一次判定才不会拖到主流程超时（原版实测教训）。
          // 2026-09-25 补：'OK' 2 token 只碰分词器路径，几乎不激活权重页——
          // 10:28 风暴里 spawn 后 4s 首批 ctxGate 全灭证明旧 warmup 没捂热。
          // 改成打一发**真实形状**的判定（几百 token 提示词），确保 prefill
          // 全链路（权重+KV cache 分配）都热了才放行；总耗时仍在秒级。
          await fetch(`${baseUrl}/completion`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              prompt: '示例：\n【触发】@bot 这游戏怎么设置私聊必回\n【群里最近】a:教程发你了 b:收到谢谢\n答：在\n【触发】bot你觉得呢\n【群里最近】a:中午吃什么 b:火锅吧 c:走起\n答：翻\n【触发】这模型多少钱\n【群里最近】a:两百多 b:蹲一个低价 c:同蹲\n答：在\n【触发】哈哈笑死\n【群里最近】a:明天开会别迟到 b:收到\n答：翻\n【触发】warmup\n【群里最近】a:xx b:yy c:zz d:ww e:vv f:uu g:tt h:ss i:rr j:qq k:pp l:oo m:nn o:mm p:ll q:kk r:jj s:ii t:hh u:gg v:ff w:ee x:dd y:cc z:bb\n答：',
              max_tokens: 4, temperature: 0
            }),
            signal: AbortSignal.timeout(60000)
          }).catch(() => {});
          log(`[localJev] ready ${baseUrl}`);
          return { ok: true, baseUrl };
        }
        if (!st.proc) break;
        await new Promise((r) => setTimeout(r, 500));
      }
      if (!st.ready) {
        st.lastError = st.lastError || 'llama-server timeout';
        log(`[localJev] not ready: ${st.lastError}`);
        return { ok: false, reason: st.lastError };
      }
      return { ok: true, baseUrl };
    } finally {
      st.starting = null;
    }
  })();
  return st.starting;
}

export async function stopLocalJev() {
  const st = inst('primary');
  if (st.proc) {
    try { st.proc.kill(); } catch { /* ignore */ }
    st.proc = null;
  }
  st.ready = false;
  return true;
}

// ── 决策底座：标签分布 + 前二名间隔 ───────────────────────────────

function normLabel(s) {
  return String(s ?? '').trim().toUpperCase().replace(/[。.!！:：\s]+/g, ' ').trim();
}

function matchLabel(raw, labels) {
  const t = normLabel(raw);
  if (!t) return null;
  for (const l of labels) {
    if (t === normLabel(l)) return l;
  }
  for (const l of labels) {
    const L = normLabel(l);
    if (t === L || t.startsWith(`${L} `) || t.includes(L)) return l;
  }
  return null;
}

// 标签同义词：小模型经常回中文或大小写变体，归一化后照用（只放不混淆的说法）。
const LABEL_SYNONYMS = {
  YES: ['YES', 'Yes', 'yes', 'Y', '是', '是的', '对', '对的', '嗯', '要', '有'],
  NO: ['NO', 'No', 'no', 'N', '否', '不是', '不', '没有', '没', '不用'],
  完: ['完', '说完了', '完了'],
  没: ['没', '没说完', '还没']
};

function synonymsOf(label) {
  const key = String(label);
  const list = LABEL_SYNONYMS[key];
  return list ? [...new Set([key, ...list])] : [key];
}

/**
 * 一个 token 归哪个标签。full = 与标签完全相同；prefix = 严格前缀且归属唯一
 * （'m' 在 {meme,none} 里谁都可能是 → 丢票不硬塞）。归不到 → null。
 */
function classifyToken(token, labels) {
  const raw = String(token ?? '').trim();
  if (!raw) return null;
  const low = raw.toLowerCase();
  const owned = [];
  for (const label of labels) {
    for (const syn of synonymsOf(label)) {
      const s = String(syn).toLowerCase();
      if (!s) continue;
      if (s === low) { owned.push({ label, kind: 'full' }); break; }
      if (s.startsWith(low)) owned.push({ label, kind: 'prefix' });
    }
  }
  if (!owned.length) return null;
  const full = owned.find((h) => h.kind === 'full');
  if (full) return full;
  const uniq = [...new Set(owned.map((h) => h.label))];
  if (uniq.length === 1) return { label: uniq[0], kind: 'prefix' };
  return null;
}

/** 从 logprobs 还原标签分布：按标签分组求和，返回 { probs, p, label, margin }。 */
export function labelDistribution(lp, labels) {
  const positions = Array.isArray(lp) ? lp.slice(0, 3) : [];
  for (let i = 0; i < positions.length; i++) {
    const cands = [positions[i], ...(Array.isArray(positions[i]?.top_logprobs) ? positions[i].top_logprobs : [])];
    const groups = new Map(labels.map((l) => [l, 0]));
    for (const t of cands) {
      const cls = classifyToken(t?.token, labels);
      if (!cls) continue;
      const v = Number(t?.logprob);
      if (!Number.isFinite(v)) continue;
      // 前缀命中的票打折：没有 grammar 时前缀可能属于别的词
      const weight = cls.kind === 'full' ? 1 : 0.85;
      groups.set(cls.label, groups.get(cls.label) + Math.exp(v) * weight);
    }
    const total = [...groups.values()].reduce((a, b) => a + b, 0);
    if (total <= 0) continue;
    const probs = Object.fromEntries(labels.map((l) => [l, groups.get(l) / total]));
    const ranked = Object.entries(probs).sort((a, b) => b[1] - a[1]);
    const top = ranked[0];
    const second = ranked[1];
    const margin = second && second[1] > 0 ? Math.log(top[1] / second[1]) : 6;
    return { probs, p: top[1], label: top[0], margin, pos: i };
  }
  return null;
}

export function grammarForLabels(labels) {
  const alts = [];
  for (const l of labels) {
    for (const s of synonymsOf(l)) {
      const t = String(s).replace(/["\\]/g, '');
      if (t && !alts.includes(t)) alts.push(t);
    }
  }
  if (!alts.length) return null;
  return `root ::= ${alts.map((a) => `"${a}"`).join(' | ')}`;
}

/**
 * 原子问句拼装（唯一入口）。形状固定「一句指令 + few-shot + 待判文本 + 答案:」——
 * 0.8B 对多段结构会一律答 NO，只有这种形状才出有效判定（原版实测）。
 * 以后做 LoRA 蒸馏，训练数据必须从这里取，保证与线上逐字相同。
 */
export function buildJevPrompt({ instruction, examples = [], labels = [], input = '', inputMaxChars } = {}) {
  const cfg = getConfig().localJev || {};
  const allowed = labels.map(String).filter(Boolean);
  const system = `只输出一个词，必须是：${allowed.join(' / ')}。不许有别的内容。`;
  const user = [
    String(instruction || '').trim(),
    ...examples.map((e) => `例: ${e[0]} → ${e[1]}`),
    `这句话: ${String(input ?? '').replace(/\s+/g, ' ').trim().slice(0, Number(inputMaxChars ?? cfg.inputMaxChars) || 160)}`,
    '答案:'
  ].filter(Boolean).join('\n');
  return { system, user, labels: allowed };
}

/** 按角色取线上那一套提示词（给蒸馏脚本用，保证和推理时一致）。 */
export function jevPromptForRole(role, input) {
  const spec = JEV_GATE_SPECS[role];
  if (!spec) return null;
  return {
    ...buildJevPrompt({ instruction: spec.instruction, examples: spec.examples, labels: spec.labels, input }),
    positive: spec.positive || '',
    roleInstruction: spec.instruction,
    roleExamples: spec.examples
  };
}

export async function jevAsk({
  role = '',
  instruction,
  labels = ['YES', 'NO'],
  examples = [],
  input = '',
  timeoutMs,
  maxTokens,
  minConfidence,
  minMargin,
  // SENDER-ID：谁说的话（QQ 号）。只进台账，不参与提示词。
  senderId = ''
} = {}) {
  const built = buildJevPrompt({ instruction, labels, examples, input });
  const allowed = built.labels;
  if (!allowed.length) return { label: null, p: 0, margin: 0, probabilities: {}, raw: '', ms: 0, abstain: true, error: 'no-labels' };
  const cfg = getConfig().localJev || {};
  const { system, user } = built;

  const thr = Number(minConfidence ?? cfg.minConfidence ?? 0.5);
  const mThr = Number(minMargin ?? cfg.minMargin ?? 0.6);

  // 判定一次标签分布 → 统一出「采信 / 弃权」结论。
  // label 以 raw（模型实际说的词）为准，p 表示整体把握 —— 两者允许不同源
  // （原版实测：多 token 标签的前缀会被相邻标签共享，分布第一名易跑偏）。
  const verdict = (raw, lp, ms) => {
    const dist = labelDistribution(lp, allowed);
    const rawLabel = matchLabel(raw, allowed);
    if (!dist) {
      return { label: rawLabel || null, p: 0, margin: 0, probabilities: {}, raw, ms, abstain: true, error: rawLabel ? 'no-prob' : `parse-fail: ${JSON.stringify(String(raw).slice(0, 40))}` };
    }
    const label = rawLabel || dist.label || null;
    const p = dist.p;
    const abstain = p < thr || dist.margin < mThr;
    return { label, p, margin: dist.margin, probabilities: dist.probs, raw, ms, abstain, threshold: thr, marginThreshold: mThr };
  };

  const t0 = Date.now();
  const release = await acquireSlot();
  if (!release) {
    noteStat(role, { ms: 0, abstain: true });
    noteDecision(role, input, { label: null, p: 0, margin: 0, abstain: true, error: 'busy', ms: 0 }, senderId);   // 台账：排队挤掉也是数据
    return { label: null, p: 0, margin: 0, probabilities: {}, raw: '', ms: 0, abstain: true, error: 'busy' };
  }
  try {
    const { baseUrl } = localJevPaths();
    const model = String(cfg.modelId || 'qwen3.5-0.8b');
    const body = {
      model,
      messages: [{ role: 'system', content: system }, { role: 'user', content: user }],
      temperature: 0,
      max_tokens: Math.min(6, Number(maxTokens ?? cfg.maxTokens) || 6),
      stream: false,
      // Qwen3.5 混合思考模型：不关思考时 completion 全进 reasoning_content，content 为空。
      enable_thinking: false,
      chat_template_kwargs: { enable_thinking: false },
      thinking: { type: 'disabled' },
      logprobs: true,
      top_logprobs: Math.max(12, allowed.length + 8)
    };
    // grammar 硬约束：输出必然是标签本身，解析失败这一类彻底消失。
    if (cfg.useGrammar !== false) {
      const g = grammarForLabels(allowed);
      if (g) body.grammar = g;
    }
    const res = await fetch(`${baseUrl}/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(Number(timeoutMs ?? cfg.judgeTimeoutMs) || 4000)
    });
    if (!res.ok) {
      const errText = await res.text().catch(() => '');
      throw new Error(`HTTP ${res.status}: ${errText.slice(0, 140)}`);
    }
    const data = await res.json();
    const out = verdict(
      String(data?.choices?.[0]?.message?.content ?? '').trim(),
      data?.choices?.[0]?.logprobs?.content || null,
      Date.now() - t0
    );
    noteStat(role, { ms: out.ms, abstain: !!out.abstain, error: !!out.error, hit: !out.abstain });
    noteDecision(role, input, out, senderId);   // 台账（决策树化第一步）
    return out;
  } catch (error) {
    const out = { label: null, p: 0, margin: 0, probabilities: {}, raw: '', ms: Date.now() - t0, abstain: true, error: String(error?.message ?? error) };
    noteStat(role, { ms: out.ms, abstain: true, error: true });
    noteDecision(role, input, out, senderId);   // 台账（错误也记——失败模式本身是数据）
    return out;
  } finally {
    release();
  }
}

/** 角色问句表：prompt 只在这里定义一次，调用方只传待判文本。 */
export const JEV_GATE_SPECS = {
  // ── 连发合并（自适应防抖）：「他这句说完了没有」────────────────────────
  // 用途见 orchestrator#burstDelayMs：原来纯靠死计时（等 settle 秒看还有没有下句），
  // 现在先问这一句，判「说完了」就把等待缩回 wakeDelayMs。
  // 原版实测底稿（两批真实消息时间线各 250/224 条）：「总是等」在串内只有 40%~47%
  // 的时候是对的（一半以上是白等）；本角色判「完」且 p≥0.8 时，25 次里 22 次真说完了
  // （88%）—— 有信号但只够支撑「高置信才动手」，所以只做缩短等待，不做延长。
  // 不进 roles 白名单：由 localJev.burstJudge.enabled 单独开关（老配置的 roles 是
  // 用户写死的显式数组，deepMerge 不会补新角色 —— 挂进去等于多个"勾了不生效"的开关）。
  burstSettleGate: {
    labels: ['完', '没'],
    instruction: '这是同一个人刚发的消息，判断他说完了没有：说完、在等你回，选「完」；还会接着发下一条，选「没」。',
    examples: [
      ['在吗', '没'],
      ['在吗 问你个事', '没'],
      ['我刚想说', '没'],
      ['还有一件事', '没'],
      ['这个报错是啥意思啊', '完'],
      ['明天下午三点开会 别迟到', '完'],
      ['那行', '完'],
      ['你推荐的歌我听了 挺好', '完']
    ],
    positive: '完'
  },
  // ── FOCUS-GATE（2026-09-27，《设计思路交接文档》§3.2：聚焦窗口「还在跟我说吗」）──
  // @ 回完 6-10s 对方又发话（没 @）→ 问 0.8B：这句是给我的还是他在跟别人聊。
  // 判「跟我」高置信 → 聚焦延续照常回；「别人」/弃权 → 聚焦结束（他再 @ 才回）。
  // 0.8B 使用边界（交接文档坑 11）：极简单门控 ✓。
  focusGate: {
    labels: ['跟我', '别人'],
    instruction: '我（机器人）刚被@后回了他一句。这是他之后又发的消息（没再@我）。判断这句是说给我的还是他在跟别人聊：接着对我说/问我/接我的话头 →「跟我」；他在回应或@别人、跟别人聊 →「别人」。',
    examples: [
      ['那你觉得呢', '跟我'],
      ['你说得对，还有别的推荐吗', '跟我'],
      ['哈哈行吧，那你忙', '跟我'],
      ['[引用 某人：xxx]我也觉得', '别人'],
      ['@某某 在吗', '别人'],
      ['兄弟们快看这个', '别人']
    ],
    positive: '跟我'
  },
  // ── TIER4-GATE（2026-09-29，《设计思路交接文档》§3.3 档 4 的判定层）────────
  // 病灶（大肥鱼群 13:19 实锤）：滑条拉满=档 4=每批必回，椿花连发 14 条刷屏。
  // 文档设计：档 4 每批消息**逐句问 AI**"值不值得回/和我有关吗"，只回判是的；
  // 直接 @ 的照旧不问。本仓 0.8B 实现按**批**问一次（逐句成本太高，批级够用）。
  // 二修收紧（2026-09-29 14:xx，Nono："偶尔搭话可以但不要一直聊下去，搭话得自然正常，
  // 最好是帮忙解决问题的搭话"）：14:06-14:15 小柚 23 连发证明旧词表太松——群友聊
  // token/省钱这类"大家都在聊"的话题她也逐句接。收紧后的判「值」标准只剩四条：
  //   ① 有人明确问机器人/叫机器人；② 机器人能**帮上忙解决问题**（答疑/纠错/给信息）；
  //   ③ 在接机器人**自己刚说的话头**；④ 主人说话。
  // 群友互聊、玩梗、吐槽、刷图、聊天机器人话题本身 → 一律「不值」。
  // 判「不值」高置信 → 静默；判失败/弃权 → 放行（文档坑 3）。
  // TIER4-OPEN（2026-10-02，Nono："聊天群可以适当放开让她们聊天搭话但得判断
  // 搭话是否正确"）：两档 → 三档。新增「勉强」= 群里话题她能自然接上一句
  //（有共同经历/她懂的话题/有人抛出可答的问题），搭话正确不突兀——放不放
  // 由调用方按概率抽（maybeChance），不是每条都插嘴。
  tier4Gate: {
    labels: ['值', '勉强', '不值'],
    instruction: '这是群里刚发的一批消息。机器人没被@，在判断要不要主动搭话。三档：「值」= 有人明确问机器人/叫机器人；机器人能帮忙解决问题（答疑/纠错/提供它才有的信息）；在接机器人自己刚说过的话头；说话的是它主人——这种必回。「勉强」= 没人叫机器人，但话题机器人能自然接上一句：有人抛出了她答得上来的问题（美食/游戏/天气/日常求助）、聊到了她的兴趣或经历、群友斗嘴起哄她能凑一句热闹——搭话不突兀。「不值」= 群友互相聊天她插不进话、纯表情/图片刷屏、专有话题她一无所知、别人在认真聊正事——插嘴就是打扰。',
    examples: [
      ['不对劲', '不值'],
      ['很不对劲', '不值'],
      ['你们咋看出的有没有问题', '不值'],
      ['美美省钱', '不值'],
      ['听说机器人都会复读', '不值'],
      ['（连续 5 条纯表情包斗图）', '不值'],
      ['（两个群友在讨论股票K线技术）', '不值'],
      ['哈哈这图真搞笑', '勉强'],
      ['今天外面下雨了好烦', '勉强'],
      ['中午吃什么好呢', '勉强'],
      ['这游戏新版本你们看了吗', '勉强'],
      ['有人会修电脑吗救命', '勉强'],
      ['@机器人 你看看这个报错', '值'],
      ['机器人，我刚那个问题解决了吗', '值'],
      ['碗还没洗完 是吗', '值'],
      ['你刚才说去翻零嘴，翻到了吗', '值'],
      ['那你觉得呢', '值']
    ],
    positive: '值'
  },
  // ── TOPIC-WRAP（2026-10-12，Nono："话题聊差不多就可以适当不用回复结束话题，
  // 没那么吵"）：家庭群专用收尾闸。FAMILY-SKIP 后家庭群百分百回，防吵改由这里管——
  // 问一次 0.8B「话题聊完了没」：判「完」= 没人有新话头/大家都在收尾寒暄 →
  // 这轮不接（消息照常标已读，她看到了）；「没」= 有新话头/有问题悬着 → 照常回。
  // 只做单门控（0.8B 使用边界，交接文档坑 11）；判失败/弃权 = 照常回（不误杀）。
  topicWrapGate: {
    labels: ['没', '完'],
    instruction: '这是家庭群里刚发的一批消息，【群里最近】是之前的对话。机器人要不要这轮继续接话：「没」= 有新话头/有人抛了问题/话题还在聊得热闹——该接。「完」= 话题已经聊到头了/大家都在说晚安收尾寒暄/没人有新东西——这轮可以不用回。',
    examples: [
      ['晚安 晚安~ 明天见', '完'],
      ['好嘞 那就这样', '完'],
      ['哈哈是的', '完'],
      ['嗯嗯', '完'],
      ['中午吃啥 我饿了', '没'],
      ['你们看今天这天气 好大雨', '没'],
      ['二姐手上有排骨件拿下来了没', '没'],
      ['姐姐我要吃炸鸡', '没']
    ],
    positive: '没'
  }
};

// ── SCENE-LEAD / SCENE-INIT（2026-10-21，Nono："能不能智能一点…让她们也有主动性，
  //    比如主动要求什么姿势、玩法，或者逆推，或者完全她们主导"）──────────────────
// 为什么这两个判断要交给 0.8B，而"进度"不交（同一批 20/16/29 条样本实测）：
//   · 主导权：正则 80% → 模型 95%。正则错的全是「你来洗碗吧」「这个你来弄一下」
//     「都行/看你」这类**日常歧义**——「你来吧」到底指床上还是指洗碗，正则不可能知道。
//     模型看得到上下文，这一类全对。这是唯一真正需要语义的地方。
//   · 主动性：两边都是 88%，但**错的不是同一批**（正则漏「去床上吧」，模型漏
//     「你先别动，让我来」）→ 取并集到 16/16。所以做"补判"，不做替代。
//   · 进度 6 档：模型只有 76%，比正则差。而且 11 条"无关键词的暗示"它 11 条全答 0——
//     0.8B 根本没有"从语气推断到哪一步"的能力（那些句子按物理事实本来也就是 0 档）。
//     → 进度**继续用正则**，一个字都不交给模型。别为了"上模型"而上模型。
//
// 两个标签都是二值/三值门控，正好落在 0.8B 的能力边界内（交接文档坑 11）。
JEV_GATE_SPECS.sceneLead = {
  labels: ['交', '没交'],
  instruction: '这是哥哥在床上（或刚抱在一起）说的一句话。判断他是不是把主动权交给她：让她自己来、自己动、自己决定怎么弄 →「交」；他要自己来、让她别动、听他的、或者只是在说别的事 →「没交」。',
  examples: [
    ['你来吧', '交'],
    ['随你', '交'],
    ['我躺着不动，你上来', '交'],
    ['逆推我试试', '交'],
    ['今天你说了算', '交'],
    ['我不动，你自己来', '交'],
    ['你想怎么弄就怎么弄', '交'],
    ['交给你了', '交'],
    ['我来', '没交'],
    ['躺好，别动', '没交'],
    ['跟着我', '没交'],
    ['趴好', '没交'],
    ['晚上吃什么', '没交'],
    ['算了吧', '没交'],
    ['你先把碗洗了', '没交'],
    ['这个你来弄一下', '没交'],
    ['你想吃啥就点啥', '没交'],
    ['都行，看你', '没交'],
    ['好~', '没交']
  ],
  positive: '交'
};

JEV_GATE_SPECS.sceneInit = {
  labels: ['发起', '跟'],
  instruction: '这是她在床上说的一句话。判断她是在主动发起（提姿势、提玩法、要求换地方、直接动手、下指令），还是只是在回应他（描述感受、应答、求他继续）：「发起」或「跟」。',
  examples: [
    ['要不换个姿势？', '发起'],
    ['我想试试在上面', '发起'],
    ['哥…换我来。', '发起'],
    ['躺下，手给我', '发起'],
    ['（把他按下去）我自己动', '发起'],
    ['去床上吧', '发起'],
    ['背对着我', '发起'],
    ['看着我', '发起'],
    ['慢一点…先别动', '发起'],
    ['唔…哥…', '跟'],
    ['全都进来了…', '跟'],
    ['别停…', '跟'],
    ['还要…', '跟'],
    ['好烫…', '跟'],
    ['嗯…', '跟'],
    ['太深了…', '跟'],
    ['哥你好坏…', '跟']
  ],
  positive: '发起'
};

// ── BURST-PREFILTER / BURST-MEMO（2026-10-19，Nono："减少判断模型的工作量"）──
// 台账实测（三台 1.9 万条 burstSettleGate）：弃权 66%、超时 1384 次、busy 1294 次，
// 而输入里 29% 是根本不该问的——纯图片/表情、网关状态刷屏、一两个字的气泡。
// 这些问下去 0.8B 也只能弃权，白占并发槽、把真正该判的请求挤成 timeout。
//   · PREFILTER：明显判不了的输入直接弃权，不发起推理（零成本）；
//   · MEMO：同一句话 10 分钟内只问一次（35% 的输入是重复的），复用上次结论。
// 只对 burstSettleGate 生效——其他闸门的输入每轮都不同，缓存没有意义。
const BURST_MEMO_MS = 10 * 60 * 1000;
const BURST_MEMO_MAX = 200;
const burstMemo = new Map();   // norm(input) → { at, label, p, margin, abstain }

/** 这条消息值不值得问"他说完了没"。不值得 → 返回原因，调用方直接弃权。 */
export function burstPrefilter(text) {
  const s = String(text ?? '').replace(/\s+/g, ' ').trim();
  if (!s) return 'empty';
  // 纯媒体占位（[图片]/[表情13]/[视频]，可能带序号、空格、多个连排）
  if (/^(?:\[(?:图片|表情|视频|语音|文件|卡片|位置)\d*\]\s*)+$/.test(s)) return 'media-only';
  // 机器人状态心跳：各类网关 / AstrBot / 通用"我是XX目前部署的模是…"自我播报
  if (/OneBot状态|版本[:：]\s*\d|运行时长[:：]/.test(s)) return 'status-noise';
  if (/目前部署的模|当前运行环境|注意到用户的\s*Toke/i.test(s)) return 'status-noise';
  // 一两个字（"嗯""？""在吗"）—— 判不出"说完没"，问了也是弃权
  if (s.replace(/[\s\p{P}]/gu, '').length <= 1) return 'too-short';
  return '';
}

function memoKey(s) { return String(s || '').replace(/\s+/g, ' ').trim(); }

export async function jevBurstDone({ text, recent = '', senderId = '' } = {}) {
  const bj = getConfig().localJev?.burstJudge || {};
  if (bj.enabled !== true) return { done: null, p: 0, margin: 0, abstain: true, reason: 'off' };
  if (!localJevEnabled()) return { done: null, p: 0, margin: 0, abstain: true, reason: 'jev-off' };
  const spec = JEV_GATE_SPECS.burstSettleGate;
  const body = String(text ?? '').replace(/\s+/g, ' ').trim();
  if (!body) return { done: null, p: 0, margin: 0, abstain: true, reason: 'empty' };
  const pre = burstPrefilter(body);
  if (pre) return { done: null, p: 0, margin: 0, abstain: true, reason: `prefilter:${pre}` };
  const input = recent
    ? `${body.slice(0, 120)}\n（他上一条：${String(recent).replace(/\s+/g, ' ').slice(0, 60)}）`
    : body.slice(0, 180);
  const mk = memoKey(input);
  const memo = burstMemo.get(mk);
  if (memo && Date.now() - memo.at < BURST_MEMO_MS) {
    noteDecision('burstSettleGate', input, { ...memo, ms: 0, memo: true }, senderId);
    return { done: memo.abstain ? null : memo.label === spec.positive, label: memo.label, p: memo.p, margin: memo.margin, abstain: memo.abstain, memo: true };
  }
  const ready = await ensureLocalJev();
  if (ready && ready.ok === false) return { done: null, p: 0, margin: 0, abstain: true, reason: ready.reason || 'not-ready' };
  const r = await jevAsk({
    role: 'burstSettleGate',
    senderId,
    instruction: spec.instruction,
    labels: spec.labels,
    examples: spec.examples,
    input,
    timeoutMs: Number(bj.timeoutMs) || 2000,
    minConfidence: Number(bj.minConfidence ?? 0.8),
    minMargin: Number(bj.minMargin ?? 1.0)
  });
  // 只缓存"问出了结论"的（含高置信弃权）；超时/busy 是环境问题，缓存了会把坏状态钉死。
  if (!r.error) {
    burstMemo.set(mk, { at: Date.now(), label: r.label, p: r.p, margin: r.margin, abstain: !!r.abstain });
    if (burstMemo.size > BURST_MEMO_MAX) {
      const oldest = [...burstMemo.entries()].sort((a, b) => a[1].at - b[1].at).slice(0, burstMemo.size - BURST_MEMO_MAX);
      for (const [k] of oldest) burstMemo.delete(k);
    }
  }
  if (r.error || r.abstain || !r.label) {
    return { done: null, p: r.p || 0, margin: r.margin || 0, abstain: true, reason: r.error || 'abstain' };
  }
  return { done: r.label === spec.positive, label: r.label, p: r.p, margin: r.margin, abstain: false, raw: r.raw };
}

// ── CTX-GATE 上下文接续闸（2026-09-23，Nono："对话上下文有问题"第二刀）─────
// 病灶（群 1102382705 实测）：快群刷屏时她接的话头距上下文尾部 1-2 分钟，
// 防抖+排队再叠一层延迟后，她回复时话题已经翻页——回答看似通顺但接的是旧话。
// 这把闸在**响应判定后、调主模型前**问一次 0.8B：
// 「触发这句话和最近的聊天是不是同一个话题？」——判「翻篇」且高置信 → 放弃这轮
// （宁可安静，不接错话）；判「同话题」或弃权 → 照常回。
// 只对**群聊随机档（tier 3）**启用：被 @/被引用/私聊的必回轮不问（那是明确召唤，
// 上下文再旧也得回）。误判方向刻意偏保守：门槛 0.75/1.2 比其他闸严。
export async function jevCtxAlive({ text, recentTail = '', senderId = '' } = {}) {
  const j = getConfig().localJev || {};
  const cg = j.ctxGate || {};
  if (cg.enabled !== true) return { alive: null, reason: 'off' };
  if (!localJevEnabled()) return { alive: null, reason: 'jev-off' };
  const body = String(text ?? '').replace(/\s+/g, ' ').trim();
  if (!body) return { alive: null, reason: 'empty' };
  const tail = String(recentTail ?? '').replace(/\s+/g, ' ').trim().slice(0, 160);
  if (!tail) return { alive: null, reason: 'no-context' };
  const ready = await ensureLocalJev();
  if (ready && ready.ok === false) return { alive: null, reason: ready.reason || 'not-ready' };
  const r = await jevAsk({
    role: 'ctxGate',
    senderId,
    instruction: '下面【触发】是别人刚对机器人说的话，【群里最近】是之后的闲聊。判断话题翻篇没有：还在聊同一件事选「在」；已经换话题/触发那句早就翻篇了选「翻」。',
    labels: ['在', '翻'],
    examples: [
      ['【触发】@bot 这游戏怎么设置私聊必回\n【群里最近】a:教程发你了 b:收到谢谢', '在'],
      ['【触发】bot你觉得呢\n【群里最近】a:中午吃什么 b:火锅吧 c:走起', '翻'],
      ['【触发】这模型多少钱\n【群里最近】a:两百多 b:蹲一个低价 c:同蹲', '在'],
      ['【触发】哈哈笑死\n【群里最近】a:明天开会别迟到 b:收到', '翻']
    ],
    input: `【触发】${body.slice(0, 90)}\n【群里最近】${tail.slice(0, 150)}`,
    // 2026-09-25 超时弃权风暴修复：实测热路径 130-640ms，但冷启动（llama-server
    // 刚 spawn、权重还在从磁盘换入）或 CPU 抢占时整批 2.2-2.8s——1500ms 预算
    // 全灭成「timeout 弃权」，而 ctxGate 弃权=照常回，等于闸白装。放宽到
    // cfg.ctxGate.timeoutMs（默认 3000）：宁慢半秒，不要整批瞎判。
    timeoutMs: Number(cg.timeoutMs) || 3000,
    minConfidence: Number(cg.minConfidence ?? 0.75),
    minMargin: Number(cg.minMargin ?? 1.2)
  });
  if (r.error || r.abstain || !r.label) return { alive: null, p: r.p || 0, margin: r.margin || 0, reason: r.error || 'abstain' };
  return { alive: r.label === '在', label: r.label, p: r.p, margin: r.margin, raw: r.raw };
}

/**
 * TOPIC-WRAP（2026-10-12，Nono："话题聊差不多就可以适当不用回复结束话题"）：
 * 家庭群收尾闸——问一次 0.8B「话题聊完了没」。
 * @returns {{done:boolean|null, label:string, p:number, margin:number, reason:string}}
 *   done=null = 弃权/关闸（照常回，不误杀）
 */
export async function jevTopicWrap({ text = '', recentTail = '', senderId = '' } = {}) {
  const j = getConfig().localJev || {};
  const g = j.topicWrapGate || {};
  // 默认开；显式 enabled:false 才关。判失败/弃权一律放行（家庭群百分百回是基调，
  // 这道闸只收"明显聊到头"的尾，宁可多说一句不误杀）。
  if (g.enabled === false) return { done: null, reason: 'off' };
  if (!localJevEnabled()) return { done: null, reason: 'jev-off' };
  const body = String(text ?? '').replace(/\s+/g, ' ').trim();
  if (!body) return { done: null, reason: 'empty' };
  const spec = JEV_GATE_SPECS.topicWrapGate;
  const ready = await ensureLocalJev();
  if (ready && ready.ok === false) return { done: null, reason: ready.reason || 'not-ready' };
  const tail = String(recentTail ?? '').replace(/\s+/g, ' ').trim().slice(0, 140);
  const input = tail ? `【群里最近】${tail}\n【这批】${body.slice(0, 140)}` : body.slice(0, 180);
  const r = await jevAsk({
    role: 'topicWrapGate',
    senderId,
    instruction: spec.instruction,
    labels: spec.labels,
    examples: spec.examples,
    input,
    timeoutMs: Number(g.timeoutMs) || 5000,
    // 「完」高置信才静默；置信阈值比 tier4 略高（家庭群基调是回，收尾要判得准才拦）
    minConfidence: Number(g.minConfidence ?? 0.82),
    minMargin: Number(g.minMargin ?? 1.5)
  });
  if (r.error || r.abstain || !r.label) {
    return { done: null, p: r.p || 0, margin: r.margin || 0, reason: r.error || 'abstain' };
  }
  return { done: r.label === '完', label: r.label, p: r.p, margin: r.margin, raw: r.raw };
}

/**
 * TIER4-GATE（2026-09-29，《设计思路交接文档》§3.3 档 4 的判定层）：
 * 档 4 命中、但这批**没点名机器人**（没@/没叫名/没引用）→ 问一次 0.8B
 * 「这批值不值得它接话」。判「不值」且高置信 → 这轮静默（消息照常标已读）。
 * 「值」/弃权/判定失败 → 按档 4 原样放行（宁可多说，不装死——文档坑 3）。
 * 点名轮不问（明确召唤必回，那是档位本义）。
 * @returns {{worth:boolean|null, label:string, p:number, margin:number, reason:string}}
 *   worth=null = 弃权/关闸（放行）
 */
export async function jevTier4Worth({ text = '', recentTail = '', senderId = '' } = {}) {
  const j = getConfig().localJev || {};
  const g = j.tier4Gate || {};
  // 默认开（Nono 2026-09-29 定盘：全响应=能看到所有消息来判断会不会，判断很重要）；
  // 显式 enabled:false 才关。roles 白名单不适用——老配置的 roles 是用户写死的显式数组，
  // 挂新角色进去等于"勾了不生效"（同 burstJudge 的处理，见 JEV_GATE_SPECS 注释）。
  if (g.enabled === false) return { worth: null, reason: 'off' };
  if (!localJevEnabled()) return { worth: null, reason: 'jev-off' };
  const body = String(text ?? '').replace(/\s+/g, ' ').trim();
  if (!body) return { worth: null, reason: 'empty' };
  const spec = JEV_GATE_SPECS.tier4Gate;
  const ready = await ensureLocalJev();
  if (ready && ready.ok === false) return { worth: null, reason: ready.reason || 'not-ready' };
  // TIER4-INPUT（2026-10-19）：**只喂这批，不喂背景**。
  // 实测（现役 0.8B，_scratch/t4-*.py）：`【群里最近】{tail}\n【这批】{batch}` 这种拼法
  // 会把判定整体拉到「勉强」——真台账 50 条里 44 条判「勉强」、「值」只出 1 条；同一批
  // 输入只喂 batch 后「值」出 5 条、判定改变 18%。背景越长越糟：tail 到 140 字时连
  // 「@机器人 你看看这个报错」都判「不值」。试过两种修法都不行——这批提到最前 2/10、
  // 给这批留预算再拼背景 2/10，只有**彻底不带背景**能到 8/10。
  // 代价：模型看不到前文，"在接机器人自己刚说过的话头"这一档判不出来（本来也判得差）。
  // 调用方仍传 recentTail，这里只是不用——留着接口，将来做两段式判定时还要它。
  const input = body.slice(0, 160);
  const r = await jevAsk({
    role: 'tier4Gate',
    senderId,
    instruction: spec.instruction,
    labels: spec.labels,
    examples: spec.examples,
    input,
    // 超时 2500 → 5000（2026-09-29 三修）：单发实测 350ms，但三台共抢一个 0.8B
    //（各 maxQueue 6），高峰 12+ 并发时排队尾延迟 2.2s+ —— 2500ms 窗口 55% 判定全灭
    // 成 timeout 弃权。5000ms 吸掉排队；触发批多等这一秒半，比乱接话便宜。
    timeoutMs: Number(g.timeoutMs) || 5000,
    // 「不值」高置信才静默；拿不准走 conservative 字段（见下），由调用方按语义决定。
    minConfidence: Number(g.minConfidence ?? 0.78),
    minMargin: Number(g.minMargin ?? 1.4)
  });
  if (r.error || r.abstain || !r.label) {
    // ABSTAIN-MEANING（2026-09-29 三修，Nono："jev 的判断完全是坏的"）：
    // 弃权分两种，不能一律当「放行」：
    //   · off/jev-off/not-ready = 功能性关闭 → 放行（退回旧行为）；
    //   · timeout/busy/parse-fail = **判了但没判成** → conservative:true。
    //     调用方（orchestrator）对 tier4 的语义是"只有明确聊自己事才接话"——
    //     判不出来就不接。错杀成本=少说一句；放行成本=又刷屏。
    const functionalOff = ['off', 'jev-off', 'not-ready', 'empty'].includes(String(r.error || ''));
    return { worth: null, conservative: !functionalOff, p: r.p || 0, margin: r.margin || 0, reason: r.error || 'abstain' };
  }
  // TIER4-OPEN（2026-10-02）：三档。值 → worth:true（必回）；勉强 → worth:'maybe'
  //（调用方按 maybeChance 抽签放行）；不值 → worth:false（静默）。
  if (r.label === '勉强') {
    return { worth: 'maybe', label: r.label, p: r.p, margin: r.margin, raw: r.raw };
  }
  return { worth: r.label === spec.positive, label: r.label, p: r.p, margin: r.margin, raw: r.raw };
}
/**
 * FOCUS-GATE（《设计思路交接文档》§3.2 AI 聚焦窗口的判定器）：
 * 他被@回完后又发话（没 @）→ 这句还是给我的吗？
 * @returns {{withMe:boolean}|{withMe:null}} withMe=null = 弃权（聚焦不冒险，按保守路径走）
 */
export async function jevFocusAlive({ text, myLastReply = '', senderId = '' } = {}) {
  const j = getConfig().localJev || {};
  const fg = j.focusGate || {};
  if (fg.enabled !== true) return { withMe: null, reason: 'off' };
  if (!localJevEnabled()) return { withMe: null, reason: 'jev-off' };
  const body = String(text ?? '').replace(/\s+/g, ' ').trim();
  if (!body) return { withMe: null, reason: 'empty' };
  const spec = JEV_GATE_SPECS.focusGate;
  const ready = await ensureLocalJev();
  if (ready && ready.ok === false) return { withMe: null, reason: ready.reason || 'not-ready' };
  const input = myLastReply
    ? `【我刚回他的】${String(myLastReply).replace(/\s+/g, ' ').slice(0, 80)}
【他刚发的】${body.slice(0, 120)}`
    : body.slice(0, 160);
  const r = await jevAsk({
    role: 'focusGate',
    senderId,
    instruction: spec.instruction,
    labels: spec.labels,
    examples: spec.examples,
    input,
    timeoutMs: Number(fg.timeoutMs) || 2500,
    // 2026-09-27 收紧（Nono："要好好判断这句话是不是在和自己说"）：默认门槛
    // 0.75/1.2 → 0.82/1.6——"跟我"判定必须高置信，拿不准一律当"别人"（宁关窗不误接）。
    minConfidence: Number(fg.minConfidence ?? 0.82),
    minMargin: Number(fg.minMargin ?? 1.6)
  });
  if (r.error || r.abstain || !r.label) return { withMe: null, p: r.p || 0, margin: r.margin || 0, reason: r.error || 'abstain' };
  return { withMe: r.label === '跟我', label: r.label, p: r.p, margin: r.margin, raw: r.raw };
}


// ── emotionGate：词表未命中时的情绪补判（喂 mood-chain）─────────────────
// 与 mood-chain 的五维（happy/excited/angry/jealous/sad）对齐 + none 弃权。
// 标签用中文单字/双字（原版实测：小模型对中文单字标签更果断）。
const EMOTION_GATE_KINDS = ['夸', '骂', '损', '悲', '平常'];
const EMOTION_GATE_HINT = {
  夸: '真心夸她/夸机器人',
  骂: '真骂人（脏字/人身攻击），不是玩笑',
  损: '损友玩闹（叫外号/哈哈哈/阴阳），不是真骂',
  悲: '难过委屈、情绪低落',
  平常: '普通闲聊，无情绪'
};

// 情绪标签 → mood-chain 五维的映射（一标签可能映射多情绪，取全部）
//
// EMOTION-DROP-SUN（2026-10-20）：摘掉「损 → angry」。
// 实测依据（夜巡成果体检-20261020.md 第 11 节，358 条真实群聊）：
//   · 五分类混淆里 238 条「平常」有 101 条被判成「损」→ 全部误记 angry；
//   · 这是 emotionGate 过判率 50.5% 的唯一来源（线上 0.45/0.8 时准确率 69.0%，
//     比「闭眼全判无情绪」的 69.6% 基线还低，属负收益）；
//   · 「损」是朋友间玩笑互怼/叫外号/撒娇，按人设「闹归闹，其乐融融」是日常，
//     不该被记成生气。三台每天互损上百次，等于天天往 angry 灌水。
// 摘掉后：判出「损」→ EMOTION_GATE_MAP 无此键 → 下方 1099 行返回 kind:null
// → mood-chain 的 `if (hint && hint.kind)` 整块跳过，不动任何情绪（回退词表逻辑）。
// 真生气靠两条路兜：① 模型判「骂」；② 线上 hard 正则（脏字/人身攻击）。
const EMOTION_GATE_MAP = {
  夸: ['happy'],
  // 损: ['angry'],   ← 已摘除，理由见上
  骂: ['angry'],
  悲: ['sad']
};

/**
 * 问一次「这句话对她是什么情绪」。返回 { kind, p, margin, raw } 或 { kind: null }。
 * 弃权/失败/关闸一律 kind:null —— 调用方（mood-chain）当没判出来，回退词表逻辑。
 */
export async function jevEmotionHint({ text, senderId = '' } = {}) {
  const j = getConfig().localJev || {};
  const roles = Array.isArray(j.roles) ? j.roles : [];
  if (!roles.includes('emotionGate')) return { kind: null, reason: 'off' };
  if (!localJevEnabled()) return { kind: null, reason: 'jev-off' };
  const body = String(text ?? '').trim();
  if (!body) return { kind: null, reason: 'empty' };
  // ── NSFW-EXEMPT（2026-10-29，小柚 12:35 整宿实锤）──────────────────────
  // 他在戏里的荤话被 0.8B 判成「骂」：提示词里写着
  //   【心情】你现在极度生气（100/100）（生气（0.8B 判「骂」p=0.60））
  // 于是整整一场戏她都"在气头上"：话变短、别过脸、答非所问，他再动就怼回去。
  // 「小骚货」「肉便器」「我操死你」在卧室里是情趣，不是人身攻击 —— 词表那条路
  // 走的是 scoldWords（滚出去/废物/贱人…），误伤少；0.8B 那条没有性语境概念。
  // 口径：句子里有**明确的性语境词** → 弃权（不动任何情绪），交回词表逻辑。
  const DIRTY_TALK = /(骚货|骚逼|小骚|肉便器|母狗|肉棒|鸡巴|阴茎|小穴|骚穴|子宫|奶子|乳头|胸部|操死|干死|内射|射进|射在|射里|抽插|爆插|发情|淫水|淫叫|湿透|舔你|含住|插进|插到|顶到|填满|灌满)/;
  if (DIRTY_TALK.test(body)) return { kind: null, reason: 'dirty-talk' };
  const ready = await ensureLocalJev();
  if (ready && ready.ok === false) return { kind: null, reason: ready.reason || 'not-ready' };
  const labels = EMOTION_GATE_KINDS.map((k) => `${k}=${EMOTION_GATE_HINT[k]}`).join('；');
  const r = await jevAsk({
    role: 'emotionGate',
    senderId,
    instruction: `给这句话分类。重点：朋友间玩笑互损/叫外号/哈哈哈 → 损；带脏字真骂 → 骂；普通聊天 → 平常。\n${labels}`,
    labels: EMOTION_GATE_KINDS,
    examples: [
      ['你今天真乖', '夸'],
      ['这做得也太棒了吧', '夸'],
      ['滚出去 废物东西', '骂'],
      ['你他妈会不会说话', '骂'],
      ['哈哈哈你又装死', '损'],
      ['小笨蛋又搞不定了吧', '损'],
      ['呜呜我今天好难受', '悲'],
      ['没意思 不想说了', '悲'],
      ['明天记得交报表', '平常'],
      ['这天气真不错', '平常']
    ],
    input: body.slice(0, 200),
    timeoutMs: 2500,
    minConfidence: Number(j.emotionMinConfidence ?? 0.45),
    minMargin: Number(j.emotionMinMargin ?? 0.8)
  });
  if (r.error || r.abstain || !r.label) return { kind: null, p: r.p || 0, margin: r.margin || 0, raw: r.raw, reason: r.error || 'abstain' };
  // 0.8B 极爱把玩闹标成真骂：无脏字、带玩笑词时强制降级损（原版实测）
  const hard = /(傻逼|智障|脑瘫|弱智|去死|贱人|滚出去|垃圾玩意|废物点心|你他妈|你妈的|去你妈|滚开|闭嘴|去死吧)/i.test(body);
  const playful = /(哈哈哈|哈哈|笑死|贴贴|好菜|菜鸟|才不|明明是|不许叫|逆天|离谱|草|乐|典)/i.test(body);
  let kind = r.label;
  if (kind === '骂' && !hard && playful) kind = '损';
  if (!EMOTION_GATE_MAP[kind]) return { kind: null, p: r.p, margin: r.margin, raw: r.raw, reason: 'none' };
  return { kind, p: r.p, margin: r.margin, raw: r.raw, source: 'localJev' };
}

/** 情绪标签 → mood-chain 五维情绪数组（调用方拿去加增量）。 */
export function emotionGateToMoods(kind) {
  return EMOTION_GATE_MAP[String(kind)] || [];
}

// ── SCENE-LEAD / SCENE-INIT 包装 ─────────────────────────────────────────────
// 两个都返回 { hit: boolean|null, label, p, margin, raw, reason }：
//   hit=null  → 弃权/失败/关闸，调用方**必须回退正则**（绝不因为模型没答就改行为）。
//   hit=true  → 模型确认。
// 只在"戏还活着"时调用（由 scene-state.js 的 warmSceneHint 统一判活），
// 日常聊天一次都不问——这两个判断只在场景里有意义，问日常纯烧 token。
// 默认开（!== false）：localJev.enabled 总闸已经管住了，不必再让用户去三个实例里加配置。
export async function jevSceneLead({ text, senderId = '' } = {}) {
  const j = getConfig().localJev || {};
  const g = j.sceneLead || {};
  if (g.enabled === false) return { hit: null, reason: 'off' };
  if (!localJevEnabled()) return { hit: null, reason: 'jev-off' };
  const body = String(text ?? '').replace(/\s+/g, ' ').trim();
  if (!body) return { hit: null, reason: 'empty' };
  const spec = JEV_GATE_SPECS.sceneLead;
  const ready = await ensureLocalJev();
  if (ready && ready.ok === false) return { hit: null, reason: ready.reason || 'not-ready' };
  const r = await jevAsk({
    role: 'sceneLead',
    senderId,
    instruction: spec.instruction,
    labels: spec.labels,
    examples: spec.examples,
    input: body.slice(0, 120),
    timeoutMs: Number(g.timeoutMs) || 1500,
    minConfidence: Number(g.minConfidence ?? 0.6),
    minMargin: Number(g.minMargin ?? 1.0)
  });
  if (r.error || r.abstain || !r.label) return { hit: null, p: r.p || 0, margin: r.margin || 0, reason: r.error || 'abstain' };
  return { hit: r.label === '交', label: r.label, p: r.p, margin: r.margin, raw: r.raw };
}

export async function jevSceneInit({ text, senderId = '' } = {}) {
  const j = getConfig().localJev || {};
  const g = j.sceneInit || {};
  if (g.enabled === false) return { hit: null, reason: 'off' };
  if (!localJevEnabled()) return { hit: null, reason: 'jev-off' };
  const body = String(text ?? '').replace(/\s+/g, ' ').trim();
  if (!body) return { hit: null, reason: 'empty' };
  const spec = JEV_GATE_SPECS.sceneInit;
  const ready = await ensureLocalJev();
  if (ready && ready.ok === false) return { hit: null, reason: ready.reason || 'not-ready' };
  const r = await jevAsk({
    role: 'sceneInit',
    senderId,
    instruction: spec.instruction,
    labels: spec.labels,
    examples: spec.examples,
    input: body.slice(0, 120),
    timeoutMs: Number(g.timeoutMs) || 1500,
    minConfidence: Number(g.minConfidence ?? 0.6),
    minMargin: Number(g.minMargin ?? 1.0)
  });
  if (r.error || r.abstain || !r.label) return { hit: null, p: r.p || 0, margin: r.margin || 0, reason: r.error || 'abstain' };
  return { hit: r.label === '发起', label: r.label, p: r.p, margin: r.margin, raw: r.raw };
}

