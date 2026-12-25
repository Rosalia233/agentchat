// 主窗口尺寸/位置的恢复与保存（2026-12-06 横屏回归 P1-1）。
// 纯函数 + 同步读写，不依赖 electron，方便单测；main 进程负责把 screen/BrowserWindow 的数据喂进来。
import fs from 'node:fs';

export const WINDOW_DEFAULTS = Object.freeze({ width: 1360, height: 860, minWidth: 960, minHeight: 640 });

// 窗口和某块屏幕工作区的交集至少要这么大，才算"用户还看得见、拖得动"。
const MIN_VISIBLE_WIDTH = 120;
const MIN_VISIBLE_HEIGHT = 80;
// 默认尺寸比屏幕大时，收缩到工作区的这个比例。
const FIT_RATIO = 0.92;

const isFiniteNumber = (value) => typeof value === 'number' && Number.isFinite(value);

function intersection(a, b) {
  const width = Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x);
  const height = Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y);
  return { width: Math.max(0, width), height: Math.max(0, height) };
}

function centerIn(workArea, width, height) {
  return {
    x: workArea.x + Math.round((workArea.width - width) / 2),
    y: workArea.y + Math.round((workArea.height - height) / 2),
    width,
    height,
  };
}

/**
 * 根据上次保存的值和当前显示器算出窗口应当出现的位置。
 * @param {object|null} saved  readSavedBounds 的结果
 * @param {{workArea:{x:number,y:number,width:number,height:number}, primary?:boolean}[]} displays
 * @param {typeof WINDOW_DEFAULTS} [defaults]
 * @returns {{x:number,y:number,width:number,height:number,minWidth:number,minHeight:number,isMaximized:boolean}}
 */
export function resolveWindowBounds(saved, displays, defaults = WINDOW_DEFAULTS) {
  const list = Array.isArray(displays) ? displays.filter((d) => d && d.workArea) : [];
  if (!list.length) throw new Error('resolveWindowBounds: 至少需要一块显示器');
  const primary = (list.find((d) => d.primary) || list[0]).workArea;
  // 极小屏幕（工作区本身比最小值还小）时，最小值跟着降，否则窗口会超出屏幕。
  const minWidth = Math.min(defaults.minWidth, primary.width);
  const minHeight = Math.min(defaults.minHeight, primary.height);

  const fallback = () => {
    const width = defaults.width > primary.width ? Math.max(minWidth, Math.round(primary.width * FIT_RATIO)) : defaults.width;
    const height = defaults.height > primary.height ? Math.max(minHeight, Math.round(primary.height * FIT_RATIO)) : defaults.height;
    return { ...centerIn(primary, width, height), minWidth, minHeight, isMaximized: false };
  };

  if (!saved || !['x', 'y', 'width', 'height'].every((k) => isFiniteNumber(saved[k]))) return fallback();

  const rect = {
    x: Math.round(saved.x),
    y: Math.round(saved.y),
    width: Math.max(minWidth, Math.round(saved.width)),
    height: Math.max(minHeight, Math.round(saved.height)),
  };

  // 挑交集最大的那块屏幕；交集太小（副屏拔了、分辨率变了）就回主屏居中。
  let best = null;
  let bestArea = 0;
  for (const d of list) {
    const hit = intersection(rect, d.workArea);
    if (hit.width >= MIN_VISIBLE_WIDTH && hit.height >= MIN_VISIBLE_HEIGHT && hit.width * hit.height > bestArea) {
      best = d.workArea;
      bestArea = hit.width * hit.height;
    }
  }
  if (!best) {
    // 保留用户的尺寸（夹到主屏内），只把位置挪回主屏居中。
    const width = Math.min(rect.width, Math.max(minWidth, primary.width));
    const height = Math.min(rect.height, Math.max(minHeight, primary.height));
    return { ...centerIn(primary, width, height), minWidth, minHeight, isMaximized: saved.isMaximized === true };
  }

  // 屏幕变小后，保存的尺寸不能比工作区还大。
  rect.width = Math.min(rect.width, Math.max(minWidth, best.width));
  rect.height = Math.min(rect.height, Math.max(minHeight, best.height));
  return { ...rect, minWidth, minHeight, isMaximized: saved.isMaximized === true };
}

/** 读保存值；文件不存在返回 null；内容坏了也返回 null，并通过 warn 记一行。 */
export function readSavedBounds(file, warn = () => {}) {
  let raw;
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch (error) {
    if (error?.code !== 'ENOENT') warn(`读取窗口位置失败：${error?.message || error}`);
    return null;
  }
  try {
    const data = JSON.parse(raw);
    if (data && data.v === 1 && ['x', 'y', 'width', 'height'].every((k) => isFiniteNumber(data[k]))) {
      return { x: data.x, y: data.y, width: data.width, height: data.height, isMaximized: data.isMaximized === true };
    }
    warn('窗口位置文件格式不对，已改用默认尺寸');
  } catch {
    warn('窗口位置文件损坏，已改用默认尺寸');
  }
  return null;
}

/** 先写临时文件再 rename，防止写到一半断电留下坏文件。 */
export function writeSavedBounds(file, bounds) {
  const data = {
    v: 1,
    x: Math.round(bounds.x),
    y: Math.round(bounds.y),
    width: Math.round(bounds.width),
    height: Math.round(bounds.height),
    isMaximized: bounds.isMaximized === true,
  };
  const tmp = file + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(data));
  fs.renameSync(tmp, file);
}
