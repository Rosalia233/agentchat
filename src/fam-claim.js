// =====================================================================
//  fam-claim —— 家庭群"一句话只一个人接"的跨进程抢答锁（2026-10-19）
// ---------------------------------------------------------------------
//  为什么要这个东西：
//    FAM-ANSWER-ANY 之后，哥哥在家庭群说的**任何**一句话都会让三台都判"必回"。
//    三台是同一个机器上的三个进程，各自独立防抖、独立唤醒（错峰 2~6 秒），
//    但生成一条回复要 10~30 秒 —— 于是第 2、3 台醒来时，第 1 台的回复**还没发出去**，
//    "看群里有没有人已经回过"这条判断抓不到，结果就是他一句话换三条回复。
//    实测 23:04「椿花，过来」：椿花 +19s 接住，小柚 +92s 又接了一遍，
//    还把小柚的台词说成了"那…椿花现在就过去"（角色都串了）。
//
//  做法：**先到先得**。以「会话 + 他最后那条消息的 id」为键，谁先醒谁落一个租约，
//    租约有效期内别的实例看到就安静让路；租约过期（默认 90 秒，够一次完整生成）
//    自动作废，不会因为某一台崩了就把他永久晾着。
//
//  放在哪：三台共用同一台机器的 os.tmpdir()。各实例的 data 目录是独立的
//    （data / data-2 / data-3），不能用；app 根目录可以但容易被当成配置文件，
//    tmpdir 更干净，重启机器自动清空。
//
//  ── CLAIM-ATOMIC（2026-10-19 深夜巡检）──────────────────────────────
//  第一版是"读文件 → 改内存 → 写回"，靠写完之后读回来核对。真并发压测
//  （三进程同时抢，跑 12 轮）抓出 **1 轮出现两个赢家**：A 写完、B 紧接着覆盖，
//  两边读回时各自都还看得见自己那一版。读-改-写这个结构本身就不是原子的，
//  再怎么核对都有窗口。
//  现在改成**文件系统互斥**：`mkdir` 是 OS 级原子操作（同名目录只可能有一个进程
//  创建成功），拿锁 → 读 → 改 → 写 → 放锁。拿不到锁就退避重试，超时宁可让路
//  （这轮少一个人说话，远好过两个人一起说）。
// =====================================================================
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const FILE = path.join(os.tmpdir(), 'qqa-fam-claim.json');
const LOCK_DIR = `${FILE}.lock`;
/** 租约时长：一次完整生成（含排队/重试）够用，又不会把人晾太久。 */
export const CLAIM_TTL_MS = 90 * 1000;
/** 互斥锁最多等多久（毫秒）。三台抢同一句就在这几毫秒里，给 800ms 足够宽裕。 */
const LOCK_WAIT_MS = 800;
/** 互斥锁超过这么久还挂着 = 持锁进程崩了，强删（正常持锁只有零点几毫秒）。 */
const LOCK_STALE_MS = 3000;

/** 同步睡眠（不占 CPU）。Node 主线程里能用的最干净的做法。 */
const SAB = new SharedArrayBuffer(4);
const I32 = new Int32Array(SAB);
function sleepSync(ms) {
  try { Atomics.wait(I32, 0, 0, Math.max(1, ms)); } catch { /* ignore */ }
}

function readAll() {
  try {
    const j = JSON.parse(fs.readFileSync(FILE, 'utf8').replace(/^\uFEFF/, ''));
    return (j && typeof j.claims === 'object' && j.claims) ? j.claims : {};
  } catch { return {}; }
}

function writeAll(claims) {
  try {
    const tmp = `${FILE}.${process.pid}.${Date.now().toString(36)}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify({ updatedAt: Date.now(), claims }, null, 2), 'utf8');
    fs.renameSync(tmp, FILE);
    return true;
  } catch { return false; }
}

/**
 * 拿跨进程互斥锁（`mkdir` 原子）。拿到返回 true，超时返回 false。
 * 注意：调用方**必须**在 finally 里放锁，否则别的进程要等 LOCK_STALE_MS 才能自愈。
 */
function acquireLock() {
  const deadline = Date.now() + LOCK_WAIT_MS;
  for (;;) {
    try {
      fs.mkdirSync(LOCK_DIR);
      return true;
    } catch (e) {
      if (e?.code !== 'EEXIST') return false;
      // 持锁进程崩了 → 僵死锁，清掉
      try {
        const st = fs.statSync(LOCK_DIR);
        if (Date.now() - st.mtimeMs > LOCK_STALE_MS) { fs.rmdirSync(LOCK_DIR); continue; }
      } catch { /* 刚被释放，继续抢 */ }
      if (Date.now() >= deadline) return false;
      sleepSync(2 + Math.floor(Math.random() * 4));
    }
  }
}

function releaseLock() {
  try { fs.rmdirSync(LOCK_DIR); } catch { /* ignore */ }
}

/** 顺手清掉过期租约，别让文件越滚越大。 */
function prune(claims, now) {
  for (const k of Object.keys(claims)) {
    const c = claims[k];
    if (!c || (now - Number(c.at || 0)) > CLAIM_TTL_MS) delete claims[k];
  }
  return claims;
}

/**
 * 试着抢这一轮的"接话权"。
 * @returns {{ok:boolean, holder?:string, ageMs?:number}}
 *   ok=true  → 抢到了（或本来就是我的），可以回
 *   ok=false → 别的姊妹正在处理这一句，本台让路
 */
export function tryClaim(key, who, now = Date.now(), ttlMs = CLAIM_TTL_MS) {
  const k = String(key || '');
  if (!k) return { ok: true };                  // 异常输入不阻塞
  const me = String(who || '');
  if (!acquireLock()) {
    // 800ms 都没拿到锁：说明另外两台正在这个文件上较劲。
    // 让路比抢答安全 —— 真需要有人说话，下一轮唤醒还会再来。
    return { ok: false, holder: '(锁竞争超时)', ageMs: 0 };
  }
  try {
    const claims = prune(readAll(), now);
    const cur = claims[k];
    if (cur && (now - Number(cur.at || 0)) <= ttlMs && String(cur.who || '') !== me) {
      return { ok: false, holder: String(cur.who || ''), ageMs: now - Number(cur.at || 0) };
    }
    claims[k] = { who: me, at: now };
    writeAll(claims);
    return { ok: true };
  } finally {
    releaseLock();
  }
}

/** 主动交还（生成失败、被闸门挡下时调用，让姊妹能接手）。 */
export function releaseClaim(key, who) {
  const k = String(key || '');
  if (!k) return;
  if (!acquireLock()) return;                   // 拿不到锁就等租约自然过期
  try {
    const claims = readAll();
    const cur = claims[k];
    if (cur && String(cur.who || '') === String(who || '')) {
      delete claims[k];
      writeAll(claims);
    }
  } finally {
    releaseLock();
  }
}

/** 只读查询（排障用）。 */
export function readClaim(key, now = Date.now(), ttlMs = CLAIM_TTL_MS) {
  const cur = readAll()[String(key || '')];
  if (!cur) return null;
  const age = now - Number(cur.at || 0);
  return age <= ttlMs ? { ...cur, ageMs: age } : null;
}
