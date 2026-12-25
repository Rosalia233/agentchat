// =====================================================================
//  llm-gate —— 三台实例共用一张卡的「生成前排队 + 回哥哥抢占」（2026-10-21）
// ---------------------------------------------------------------------
//  为什么要这个东西：
//    三台是同一台机器上的三个进程，各自独立唤醒。9B 只有一个 llama-server，
//    `--parallel 7` 下三台一起跑 prefill 会互相抢算力（实测两个大 prefill
//    并发：慢的那个被拖 1.56x，各自 6.6s / 9.0s，而独占只要 5.8s）。
//    更要命的是**排队**：哥哥说话时如果两个姊妹正在生成，他的请求排在后面，
//    得等她们整段 prefill 跑完才轮到自己 —— 这才是"回复慢"的体感来源。
//
//  做法：
//    1) 生成前先抢闸（跨进程，容量默认 1）。抢不到就排队等。
//    2) 哥哥的请求是 owner 级：① 排到队首；② 如果当前持闸的是姊妹互聊（chat），
//       直接给它打一个抢占标记，姊妹的请求自己 abort 掉（llama.cpp 在客户端
//       断连时会把 CANCEL 任务插到队首，真的释放 GPU —— 源码
//       `~server_response_reader() { stop(); }`，线上日志实测 1149 次 cancel task）。
//
//  ── 三条硬规矩（都是踩过坑换来的）──────────────────────────────────
//  ① **fail-open**：闸自己出任何问题都必须让请求照常发出去。宁可退化成今天
//     的样子，也不能因为一个 JSON 文件写坏了就全站哑火。
//  ② **跨进程状态不能用"读-改-写+读回核对"**（不原子，会出双赢家）。
//     统一用 `mkdir` 互斥（OS 级原子）+ 僵死锁自愈。
//  ③ **持闸进程崩了必须能自愈**：既看 pid 是否还活着，也看持闸时长上限。
//     否则一台崩在生成里，另外两台要等到租约过期才能说话。
//
//  放在哪：三台共用 os.tmpdir()（各实例的 data 目录是独立的，不能用）。
// =====================================================================
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const FILE = path.join(os.tmpdir(), 'qqa-llm-gate.json');
const LOCK_DIR = `${FILE}.lock`;
/** 互斥锁最多等多久。三台抢同一个文件就在这几毫秒里，800ms 足够宽裕。 */
const LOCK_WAIT_MS = 800;
/** 互斥锁超过这么久还挂着 = 持锁进程崩了，强删（正常持锁只有零点几毫秒）。 */
const LOCK_STALE_MS = 3000;
/** 持闸时长上限：超过就当僵死。GATE-TTL（2026-10-30）：180s → 120s；单次请求 timeoutMs 已收到 45s。 */
const HOLDER_TTL_MS = 120 * 1000;
/** 排队轮询间隔。太密浪费，太疏抢占反应慢。 */
const POLL_MS = 120;
/** 被抢占标记的轮询间隔（持闸方用）。 */
const WATCH_MS = 400;

export const DEFAULTS = {
  enabled: true,
  capacity: 1,
  /** 哥哥能不能抢占姊妹互聊 */
  ownerPreempt: true,
  /** 同一个持闸者 60 秒内最多被抢几次，防"他一直在说话 → 姊妹永远说不完" */
  preemptCooldownMs: 60 * 1000,
  preemptMaxPerMinute: 2,
  /** 排队超时：超了就直接放行（fail-open），绝不让请求卡死。
   *  GATE-WAIT-SHORT（2026-10-30，Nono："回复速度有点太慢了"）：25s → 10s。
   *  线上 14 次排队实测 p50 17.6s / p75 49.3s / max 213.5s —— 全是纯等待，
   *  比一次完整 prefill 还长，而等到之后还要再跑 15~20s 模型。25s 这个值
   *  等于"前面那台跑完一整轮，我再从头跑一轮"，体感就是半分钟起步。
   *  10s ≈ 一次热缓存生成（7s prefill + 2s decode）。等不到就并发跑：
   *  两个并发 prefill 各自慢 ~1.5x，但总墙钟和串行差不多，而**第二个人**
   *  从"等 25s 再跑 20s"变成"10s 就开始跑" —— 对他只有快，没有慢。 */
  waitTimeoutMs: 10 * 1000
};

// ── 同步睡眠（不占 CPU）。和 fam-claim 一样用 Atomics.wait。 ──────────
const SAB = new SharedArrayBuffer(4);
const I32 = new Int32Array(SAB);
function sleepSync(ms) {
  try { Atomics.wait(I32, 0, 0, Math.max(1, ms)); } catch { /* ignore */ }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function readState() {
  try {
    const j = JSON.parse(fs.readFileSync(FILE, 'utf8').replace(/^\uFEFF/, ''));
    if (!j || typeof j !== 'object') return { holder: null, queue: [], preempt: null, lastPreempt: null };
    return {
      holder: j.holder && typeof j.holder === 'object' ? j.holder : null,
      queue: Array.isArray(j.queue) ? j.queue : [],
      preempt: j.preempt && typeof j.preempt === 'object' ? j.preempt : null,
      lastPreempt: j.lastPreempt && typeof j.lastPreempt === 'object' ? j.lastPreempt : null
    };
  } catch {
    return { holder: null, queue: [], preempt: null, lastPreempt: null };
  }
}

function writeState(st) {
  try {
    const tmp = `${FILE}.${process.pid}.${Date.now().toString(36)}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify({ updatedAt: Date.now(), ...st }, null, 2), 'utf8');
    fs.renameSync(tmp, FILE);
    return true;
  } catch { return false; }
}

function acquireLock() {
  const deadline = Date.now() + LOCK_WAIT_MS;
  for (;;) {
    try { fs.mkdirSync(LOCK_DIR); return true; } catch (e) {
      if (e?.code !== 'EEXIST') return false;
      try {
        const st = fs.statSync(LOCK_DIR);
        if (Date.now() - st.mtimeMs > LOCK_STALE_MS) { fs.rmdirSync(LOCK_DIR); continue; }
      } catch { /* 刚被释放 */ }
      if (Date.now() >= deadline) return false;
      sleepSync(2 + Math.floor(Math.random() * 4));
    }
  }
}
function releaseLock() {
  try { fs.rmdirSync(LOCK_DIR); } catch { /* ignore */ }
}

/** pid 还活着吗。EPERM 说明进程在、只是不归我管 —— 也算活着。 */
function pidAlive(pid) {
  const n = Number(pid);
  if (!Number.isFinite(n) || n <= 0) return false;
  try { process.kill(n, 0); return true; } catch (e) { return e?.code === 'EPERM'; }
}

/** 清掉僵死的持闸者和已经死掉的排队者。调用方必须已持锁。 */
function prune(st, now) {
  const h = st.holder;
  if (h) {
    const age = now - Number(h.since || 0);
    if (age > HOLDER_TTL_MS || !pidAlive(h.pid)) st.holder = null;
  }
  st.queue = st.queue.filter((q) => q && pidAlive(q.pid) && (now - Number(q.since || 0)) < HOLDER_TTL_MS);
  if (st.preempt) {
    const alive = st.holder && String(st.holder.who || '') === String(st.preempt.who || '');
    if (!alive || (now - Number(st.preempt.at || 0)) > 30000) st.preempt = null;
  }
  return st;
}

let __cidSeq = 0;
function newCid() {
  __cidSeq += 1;
  return `${process.pid}-${Date.now().toString(36)}-${__cidSeq}`;
}

// ── OWNER-POINTED-PRIORITY（2026-10-24，Nono："我喊的那个人优先回复，其他人排队"）──
// 原来队列只是**记账**：谁先轮询到 `!holder` 谁就抢到闸，先到先得靠的是运气。
// 三台错峰只有 0~6 秒，几乎同时到，于是"被点名的那台"经常被没被点名的顶掉。
// 现在：
//   ① 队列按 (优先级, 到达时间) 排序；
//   ② **只有队头能拿闸**（`!holder` 时非队头一律继续等），排队顺序才真的有效；
//   ③ owner-pointed 可以抢 chat（和 owner 原来一样），但**不抢已经开跑的 owner**
//      —— 抢掉别人的 owner 请求 = 那台白跑 20 秒 prefill 且一句话不说。
const PRI = { 'owner-pointed': 3, owner: 2, chat: 1 };
const priOf = (k) => PRI[String(k || '')] || 1;
/** 同优先级按到达时间；高优先级整体在前。 */
const cmpQueue = (a, b) =>
  (priOf(b?.kind) - priOf(a?.kind)) || (Number(a?.since || 0) - Number(b?.since || 0));

/**
 * 抢生成闸。**永不抛异常**；抢不到（超时）时返回一个"未持闸"的 handle，
 * 请求照常发出去（fail-open）。
 *
 * @param {object} o
 * @param {string} o.who     实例名（小柚/桐子/椿花），用于日志和抢占定向
 * @param {'owner-pointed'|'owner'|'chat'} [o.kind]
 *        owner-pointed = 哥哥**点名叫的就是这一台**（排最前）
 *        owner         = 哥哥在等（没点名，或他喊的是全家）
 *        chat          = 姊妹互聊/自续
 * @param {number} [o.slot]  仅用于日志
 * @param {AbortSignal} [o.signal]
 * @param {object} [o.opts]  覆盖 DEFAULTS
 * @returns {Promise<{release:Function, watch:Function, waitedMs:number, held:boolean, preempted:boolean}>}
 */
export async function acquireGate(o = {}) {
  const opts = { ...DEFAULTS, ...(o.opts || {}) };
  const who = String(o.who || 'unknown');
  const kind = o.kind === 'owner-pointed' ? 'owner-pointed' : (o.kind === 'owner' ? 'owner' : 'chat');
  const signal = o.signal || null;
  const cid = newCid();
  const t0 = Date.now();
  const deadline = t0 + Math.max(2000, Number(opts.waitTimeoutMs) || DEFAULTS.waitTimeoutMs);

  let preempted = false;
  let watchTimer = null;
  let onPreempt = null;
  let held = false;

  const noop = {
    release() {},
    watch(cb) { onPreempt = cb; },
    get waitedMs() { return Date.now() - t0; },
    get held() { return false; },
    get preempted() { return preempted; }
  };

  if (opts.enabled === false) return noop;

  // ── 排队循环 ────────────────────────────────────────────────────
  for (;;) {
    if (signal?.aborted) return noop;
    if (!acquireLock()) {
      // 800ms 拿不到文件锁：另外两台正在这个文件上较劲。让路（fail-open）。
      return noop;
    }
    let got = false;
    try {
      const now = Date.now();
      const st = prune(readState(), now);

      // 我已经在队里就更新一下（kind 可能升级成 owner）
      const meInQ = st.queue.find((q) => q.cid === cid);
      if (meInQ) { meInQ.kind = kind; } else {
        st.queue.push({ cid, who, pid: process.pid, kind, slot: o.slot ?? null, since: now });
      }
      st.queue.sort(cmpQueue);
      const iAmHead = String(st.queue[0]?.cid || '') === cid;

      if (!st.holder) {
        if (iAmHead) {
          st.holder = { cid, who, pid: process.pid, kind, slot: o.slot ?? null, since: now };
          st.queue = st.queue.filter((q) => q.cid !== cid);
          st.preempt = null;
          writeState(st);
          got = true;
        } else {
          // 前面还有人（优先级比我高，或比我早到）→ 排着，别抢
          writeState(st);
        }
      } else if (String(st.holder.cid) === cid) {
        got = true;                       // 已经是我的（重入）
      } else {
        // owner / owner-pointed 抢 chat：打抢占标记。
        // **不抢已经开跑的 owner** —— 抢掉等于那台白跑 20 秒 prefill 还一句话不说。
        const canPreempt = priOf(kind) >= 2
          && opts.ownerPreempt !== false
          && priOf(st.holder.kind) < 2
          && !(st.preempt && String(st.preempt.who || '') === String(st.holder.who || ''));
        if (canPreempt) {
          // 冷却：同一个持闸者短时间内被抢太多次就放它跑完
          const last = st.lastPreempt && String(st.lastPreempt.who || '') === String(st.holder.who || '')
            ? Number(st.lastPreempt.at || 0) : 0;
          if (now - last > (opts.preemptCooldownMs ?? DEFAULTS.preemptCooldownMs)) {
            st.preempt = { who: String(st.holder.who || ''), cid: String(st.holder.cid || ''), at: now, by: who };
            st.lastPreempt = { who: String(st.holder.who || ''), at: now };
          }
        }
        writeState(st);
      }
    } finally {
      releaseLock();
    }

    if (got) {
      held = true;
      const waitedMs = Date.now() - t0;
      // 等超过 1.5s 就打一行日志：调排队策略时这是唯一的现场证据
      if (waitedMs > 1500) {
        console.log(`[llm-gate] ${who}(${kind}) 排队 ${waitedMs}ms 才拿到闸`);
      }
      break;
    }
    if (Date.now() >= deadline) {
      // fail-open：等太久了，直接放行，别把人晾着
      return { ...noop, waitedMs: Date.now() - t0 };
    }
    await sleep(POLL_MS + Math.floor(Math.random() * 60));
  }

  const handle = {
    watch(cb) {
      onPreempt = cb;
      if (watchTimer) return;
      watchTimer = setInterval(() => {
        try {
          const st = readState();
          const p = st.preempt;
          if (!p) return;
          const mine = String(p.cid || '') === cid
            || (String(p.who || '') === who && String(p.cid || '') === '');
          if (mine) {
            preempted = true;
            try { onPreempt && onPreempt(); } catch { /* ignore */ }
          }
        } catch { /* ignore */ }
      }, WATCH_MS);
      if (watchTimer.unref) watchTimer.unref();
    },
    release() {
      if (watchTimer) { clearInterval(watchTimer); watchTimer = null; }
      if (!held) return;
      held = false;
      if (!acquireLock()) return;        // 拿不到锁就等 TTL 自愈
      try {
        const st = prune(readState(), Date.now());
        if (st.holder && String(st.holder.cid) === cid) st.holder = null;
        st.queue = st.queue.filter((q) => q.cid !== cid);
        if (st.preempt && String(st.preempt.cid || '') === cid) st.preempt = null;
        writeState(st);
      } finally { releaseLock(); }
    },
    get waitedMs() { return Date.now() - t0; },
    get held() { return held; },
    get preempted() { return preempted; }
  };
  return handle;
}

/** 排障用：读当前闸状态。 */
export function readGate() {
  return readState();
}
