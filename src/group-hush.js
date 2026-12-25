// GROUP-HUSH —— 跨机位群聊节流（2026-10-15，Nono："消息发的短而密，有点吵人了"）
// ─────────────────────────────────────────────────────────────────────────────
// 背景：三个机位是**独立进程**，各自决定要不要回群里的消息——他说一句话，三台同时
// 抢答；然后姊妹互相接话自嗨。实测 15:59-16:05：他一条"我做晚饭" → 三台 29 条
// （平均 10 字、中位间隔 10s、两台同一秒各发一条）。
// 治法：三个数据目录（data/data-2/data-3）的**共同父目录**放一份共享节流文件，
// 三台都读写同一份：
//   ① 60s 窗口内本群 bot 消息已 ≥3 批 → 新的一批**不发**（太吵，整批丢弃）
//   ② 窗口内已有 1-2 批 → 这批**推迟几秒**再发（错开同一秒的撞车）
// 用户自己的消息不计数；只对群聊生效，私聊不受影响。
import fs from 'node:fs';
import path from 'node:path';
import { DATA_DIR } from './config.js';

const FILE = path.join(path.dirname(DATA_DIR), 'group-hush.json');
const WINDOW_MS = 60 * 1000;
const CAP = 3;            // 60s 内最多 3 批 bot 消息
const STAGGER_MS = 5000;  // 第 2/3 批错开 5s 起
// OWNER-STAGGER（2026-10-21，Nono："提高回复速度，越低越好"）：
// bypass（哥哥在等回话、这台还没接）时错峰从 5~7s 压到 0.8~1.2s。
// 时间账本实测（家群 13:37:45 那轮）：建提示词 0.5s + 主调用 7.8s + 裁判 1.4s
// + **错峰 6.2s** + 首条延迟 2s ≈ 18s —— 错峰是仅次于 prefill 的第二大项，
// 而它挡的是"两台同一秒各发一条"，1 秒足够排先后；5 秒只是纯等待。
// 姊妹互聊（bypass=false）维持原 5~7s，那里的"有一搭没一搭"是有意为之。
const STAGGER_OWNER_MS = 800;

function readState() {
  try { return JSON.parse(fs.readFileSync(FILE, 'utf8')) || {}; } catch { return {}; }
}
function writeState(st) {
  try { fs.writeFileSync(FILE, JSON.stringify(st), 'utf8'); } catch { /* 节流失败不影响发送 */ }
}

/**
 * 群聊发送前的跨机位节流闸。返回 { ok:false } = 这批不发了；
 * { ok:true, stagger } = 可以发，stagger>0 先睡这么久错开。
 * OWNER-HUSH-EXEMPT（2026-10-18，Nono："我说的话优先级回复最高"）：bypass=true
 * （哥哥在等回话、这台还没接）时**不扣批**，只保留错开间隔——他的一句话不该
 * 因为姊妹刷满三批就没人答。
 */
export function groupHushGate(chatKey, { bypass = false } = {}) {
  if (!String(chatKey || '').startsWith('group:')) return { ok: true, stagger: 0 };
  // 平台群按频道分会话：节流按"群"算 —— 不然三个区各说三批，听着还是一个群在刷屏。
  chatKey = String(chatKey).replace(/(:web_[^:]+):_[^:]*$/, '$1');
  const now = Date.now();
  const st = readState();
  const arr = (Array.isArray(st[chatKey]) ? st[chatKey] : []).filter((t) => now - Number(t) < WINDOW_MS);
  if (arr.length >= CAP && !bypass) {
    writeState({ ...st, [chatKey]: arr });
    return { ok: false, recent: arr.length };
  }
  const claim = now;
  arr.push(claim);
  writeState({ ...st, [chatKey]: arr });
  // 第 2/3 批才错峰；哥哥在等的时候只留 1 秒级的排先后（见 STAGGER_OWNER_MS 注释）。
  const base = bypass ? STAGGER_OWNER_MS : STAGGER_MS;
  const jitter = bypass ? 400 : 2000;
  return { ok: true, stagger: arr.length > 1 ? base + Math.floor(Math.random() * jitter) : 0, claim };
}

/**
 * HUSH-REFUND（2026-10-29，实测 69 轮"写好却没发出去"）───────────────
 * 病灶：这个闸在 sendTextBatch **最前面**就先占一个窗口名额；可它后面还压着
 * 二十多道闸（SLEEP-GATE / 宵禁 / 重复类 / 越档 / LEAK-GUARD …）。那些闸只要
 * 把整批清空，这一批其实**一个字都没发**，名额却已经用掉了 —— 于是：
 *   ① 三台里只要有一台在空转，窗口很快被占满，把真正要说话的那台也扣下；
 *   ② 她"写好被拦"的那几十轮，QQ 上什么都没发生，可节流账上算她说过三次。
 * 修：批次被清空时把占位还回去（只删自己那条时间戳，不碰别人的）。
 */
export function groupHushRefund(chatKey, claim) {
  if (!claim || !String(chatKey || '').startsWith('group:')) return;
  chatKey = String(chatKey).replace(/(:web_[^:]+):_[^:]*$/, '$1');
  try {
    const st = readState();
    const arr = Array.isArray(st[chatKey]) ? st[chatKey] : [];
    const i = arr.indexOf(claim);
    if (i >= 0) { arr.splice(i, 1); writeState({ ...st, [chatKey]: arr }); }
  } catch { /* 归还失败不影响发送 */ }
}
