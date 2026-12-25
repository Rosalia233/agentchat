// memory-callback —— 记忆主动召回的读取口（写方是 plugins/memory-callback）
// ─────────────────────────────────────────────────────────────────────────────
// prompt.js 每轮调 callbackBlock()：插件在"时机到了"时把一条旧事写进
// memory-callback.json 的 pending；这里现读现消费（一次性，与 peer-urge 同款）。
// 红线：
//   · 检索不到就不提（插件侧保证）——读取侧同样：pending 不存在/过期 → null；
//   · 绝不出现"根据我的记忆/记录显示"口吻——注入的是"你自己记得的事"；
//   · 任何失败 → null（她这轮不翻旧账，无损）。
import fs from 'node:fs';
import path from 'node:path';
import { DATA_DIR } from './config.js';

export const CALLBACK_FILE = 'memory-callback.json';

// ── FAULT-TRACE（2026-10-23）：这函数最外层写着 `catch { return null }` ────────
// 而 null 的意思是「这轮没有旧账可翻」。写盘失败（清不掉 pending）也会走到那条
// catch —— 症状是**同一条旧事每轮重复注入**（pending 没清掉），或者干脆从此不再
// 翻旧账，两种都"日志干净"。
// 这里只加一行落盘，不改返回值：红线文档写的是"任何失败 → null（无损）"，
// 那个语义是对的（这轮不提旧事确实无损），错的是**谁都不知道它在失败**。
// ⚠ 与 self-state.js 的 __fault 同款；两边各自实现是因为不想让 memory-callback
//   反向依赖 self-state（它只被 prompt.js 调用，依赖链要保持浅）。
function __fault(where, err) {
  try {
    const e = err || {};
    fs.appendFileSync(path.join(DATA_DIR, 'faults.jsonl'), JSON.stringify({
      at: new Date().toISOString(),
      where,
      err: String(e.message || e).slice(0, 300),
      code: String(e.code || '')
    }) + '\n', 'utf8');
  } catch { /* 连日志都写不了 —— 不再套娃 */ }
}

function readState() {
  try {
    const j = JSON.parse(fs.readFileSync(path.join(DATA_DIR, CALLBACK_FILE), 'utf8').replace(/^\uFEFF/, ''));
    return j && typeof j === 'object' ? j : {};
  } catch { return {}; }
}

/**
 * 注入块（string|null）：
 *   【旧账】时机提示（她此刻怎么用这条记忆）+ 旧事片段。
 * 一次性：pending 注入即清（这一轮带上了，下一轮不再重复）。
 */
export function callbackBlock(now = Date.now()) {
  try {
    const st = readState();
    const p = st.pending;
    if (!p || typeof p !== 'object') return null;
    const ttl = Number(p.ttlMs) || 60 * 1000;
    if (now - (Number(p.at) || 0) > ttl) {
      // 过期的 pending 清掉（下轮不来烦）
      try {
        delete st.pending;
        const f = path.join(DATA_DIR, CALLBACK_FILE);
        const tmp = `${f}.tmp`;
        fs.writeFileSync(tmp, JSON.stringify({ ...st, updatedAt: Date.now() }, null, 2), 'utf8');
        fs.renameSync(tmp, f);
      } catch { /* 清不掉就算了，读侧反正会忽略 */ }
      return null;
    }
    const hint = String(p.text || '').trim();
    const snippet = String(p.snippet || '').trim();
    if (!hint || !snippet) return null;
    const when = String(p.when || '').trim();
    // 消费：清 pending（一次性注入）
    try {
      delete st.pending;
      const f = path.join(DATA_DIR, CALLBACK_FILE);
      const tmp = `${f}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify({ ...st, updatedAt: Date.now() }, null, 2), 'utf8');
      fs.renameSync(tmp, f);
    } catch { /* 写不进也先注入（这轮内容已在手） */ }
    return `【旧账】${hint}\n（你记得的旧事：${when ? `${when}——` : ''}「${snippet}」）`;
  } catch (e) { __fault('callbackBlock', e); return null; }
}
