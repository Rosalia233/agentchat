// weather —— 天气关怀的读取口（写方是 plugins/weather-care）
// ─────────────────────────────────────────────────────────────────────────────
// prompt.js 每轮调 weatherBlock()：把 weather.json 里的当前天气变成一行
// "她能感知到的事实"（今天多少度/比昨天冷），有提醒许可时附带一句一次性 hint。
// 与 immersion/peer-urge 同款：插件写、src 读；一次性内容注入即消费。
import fs from 'node:fs';
import path from 'node:path';
import { DATA_DIR } from './config.js';

export const WEATHER_FILE = 'weather.json';

function readWeatherState() {
  try {
    const j = JSON.parse(fs.readFileSync(path.join(DATA_DIR, WEATHER_FILE), 'utf8').replace(/^\uFEFF/, ''));
    return j && typeof j === 'object' ? j : {};
  } catch { return {}; }
}

function writeWeatherState(st) {
  try {
    const f = path.join(DATA_DIR, WEATHER_FILE);
    const tmp = `${f}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify({ ...st, updatedAt: Date.now() }, null, 2), 'utf8');
    fs.renameSync(tmp, f);
  } catch { /* 写不进就算了 */ }
}

/** weather_code → 人话（与插件侧一致）。 */
function codeWord(code) {
  if (code === 0) return '晴';
  if (code <= 3) return '多云';
  if (code >= 95) return '雷雨';
  if (code >= 51 && code <= 67) return '雨';
  if ((code >= 71 && code <= 77) || code === 85 || code === 86) return '雪';
  if (code >= 45 && code <= 48) return '雾';
  return '';
}

/**
 * 注入块（string|null）：
 *   · 天气事实行：数据 2 小时内才注入（太旧不注，宁可不说）；
 *   · notice（温差/雨/高温提醒）：一次性，注入即消费；
 *   · outing（他刚说要出门）：一次性，注入即消费。
 * 没绑城市 / 没数据 / 全过期 → null。
 */
export function weatherBlock(now = Date.now()) {
  try {
    const st = readWeatherState();
    const w = st.weather;
    if (!w || !w.fetchedAt || now - Number(w.fetchedAt) > 2 * 60 * 60 * 1000) return null;
    const parts = [];
    // 事实行：轻，只给她感知，不指挥
    let fact = `【天气】你现在所在的城市是${w.city || ''}，此刻 ${w.temp}°C`;
    const cw = codeWord(Number(w.code));
    if (cw) fact += `、${cw}`;
    if (Number.isFinite(w.tMax) && Number.isFinite(w.tMin)) fact += `，今天大约 ${w.tMin}~${w.tMax}°C`;
    if (Number.isFinite(w.yMax) && Number.isFinite(w.tMax)) {
      const d = Number(w.tMax) - Number(w.yMax);
      if (d <= -4) fact += `（比昨天冷了不少）`;
      else if (d >= 5) fact += `（比昨天热了不少）`;
    }
    fact += '。（这是你自己能感觉到的冷暖，聊天里自然带到就行，别当播报员）';
    parts.push(fact);
    // 一次性许可（注入即消费，与 peer-urge 同款）
    for (const key of ['notice', 'outing']) {
      const e = st[key];
      if (e && now - (Number(e.at) || 0) < 30 * 60 * 1000 && String(e.hint || '').trim()) {
        parts.push(String(e.hint).trim());
        delete st[key];
        writeWeatherState(st);
      }
    }
    return parts.length ? parts.join('\n') : null;
  } catch { return null; }
}
