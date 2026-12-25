/**
 * OUT-FALLBACK：出站闸全灭、但她**确实被点名了**时，垫的那一句。
 *
 * 为什么要单独一个文件：这跟 `scene-state.js` 的 `jumpFallbackLine` 不是一回事——
 *   - `jumpFallbackLine`：她**越档**了（演到了他还没做的那一步），按场景档位选词；
 *   - 这里：她没越档，只是说的话**全被复读 / 道具循环 / 贬词 / 翻旧账**这些闸拦掉了，
 *     而她这一轮是被他叫到的 —— 这时候沉默最难看他。
 *
 * 为什么不是"全灭就垫"（2026-10-21 实测修正）：
 *   扫 15 次「正文抢救失败」，**全部**发生在家庭群、且全是内容重复类闸
 *   （REPEAT-GUARD 相似度 0.99 / PROP-LOOP「碗」30 分钟内第 8 次）。
 *   那几次她只是自己想接一句、又跟前文重了 —— 沉默本来就是对的，
 *   垫一句「…嗯。」纯属噪音。真正该垫的只有「被点名却没回」。
 *
 * 选词规矩：
 *   ① 极短、纯中文（英文占比过高会被 REASONING-LEAK 整条吞掉，见 image-draw 的 FAIL-VOICE）；
 *   ② **不带任何结果词 / 档位词**，免得自己撞越档闸；
 *   ③ 语义是「我在，你再说一遍」——不是新话题，也不会跟她上一句撞。
 * 离线断言：_scratch/out-fallback-check.mjs
 */

const LINES = {
  小柚: ['嗯，我在。', '哥？', '…怎么啦。', '在呢。'],
  桐子: ['…干嘛。', '嗯？', '说。', '…在。'],
  椿花: ['…在。', '嗯。', '…哥？', '我听着。'],
};
const GENERIC = ['…嗯。', '在。', '…嗯？', '我听着。'];

/**
 * @param {{name?:string, avoid?:string, ownerAsk?:boolean}} [o]
 *   avoid   = 她上一句（避开，防连说两句一样）
 *   ownerAsk= 他最后那句是不是**问句**
 * @returns {string}
 */
export function addressedFallbackLine({ name = '', avoid = '', ownerAsk = false } = {}) {
  const A = String(avoid || '');
  const arr = LINES[String(name || '').trim()] || GENERIC;
  // ASK-BACK（2026-10-21 家群实锤）：他问「怎么了」，整批被闸拦光后垫了「嗯，我在。」——
  // 那句是在回答「你在吗」，对着「怎么了」就是答非所问，读起来像没听见他说话。
  // 他既然在问，就垫一句**问回去**的（"哥？""…怎么啦。"），至少接住了话头。
  const ASKISH = /[？?]|怎么|干嘛|什么|为啥|哪|谁|是不是|要不要/;
  const pool = ownerAsk ? arr.filter((s) => ASKISH.test(s)) : [];
  const use = pool.length ? pool : arr;
  // 优先挑一句她上一句里没有的；全撞上了取第一条（宁可重复也不能哑）
  return use.find((s) => !A.includes(s)) || use[0];
}

export const __LINES_FOR_TEST = { LINES, GENERIC };
