// 角色卡「可用工具」区与 api.tools 白名单联动。
// 白名单改了 → 重写 roleText 里标记区之间的内容，开的工具留下用法，关的删掉。
import { getConfig } from './config.js';

export const ROLE_TOOLS_START = '<!--tools:start-->';
export const ROLE_TOOLS_END = '<!--tools:end-->';

/** 工具 → 写进角色卡的用法（短、像人设附录，不是 API 文档）。 */
export const TOOL_ROLE_GUIDES = {
  send_message: 'send_message：想说话就调用；分条用字符串数组，例如 ["在的","咋了"]。正文不会发到 QQ。',
  finish: 'finish：确认这轮不用再说了就调用它收尾（可带一句 summary，不会发到群里）。',
  get_recent_messages: 'get_recent_messages：往前翻更早的聊天记录；返回的 messageId（#数字）可用来引用或看图。',
  get_message_detail: 'get_message_detail：按 messageId 查单条消息详情（发送者、正文、媒体）。',
  send_sticker: 'send_sticker：发表情；stickerId 必须是 list_stickers 返回的 id。一条消息只能一张表情，不能和文字同气泡。',
  list_stickers: 'list_stickers：查/搜收藏表情库，拿到可用的 stickerId。',
  get_sticker_image: 'get_sticker_image：看一张没备注的表情图（视觉可直接看懂），看完可用 sticker_note 记一句。',
  sticker_note: 'sticker_note：给表情写备注/tags，方便以后按情绪检索。',
  collect_sticker: 'collect_sticker：收藏别人刚发的表情/图片进自己的库（先 get_message_images 看一眼再收）。',
  send_image: 'send_image：发网图直链；需要时先 preview=true 看一眼。',
  search_images: 'search_images：搜图拿直链，再用 send_image 发。',
  identify_image: 'identify_image：以图认人/认角色（messageId/stickerId/url）。认不出表情是谁时用，别瞎猜、别说这是我。',
  get_message_images: 'get_message_images：看某条消息里的图片/表情（用聊天记录里的 #数字）。',
  web_search: 'web_search：联网搜实时信息/梗/不确定的事实；多搜几步再回。',
  web_fetch: 'web_fetch：打开网页读正文；搜到结果后优先点开最相关的 1~2 条。',
  send_poke: 'send_poke：QQ 拍一拍；群聊传 targetUserId，私聊可省。',
  get_active_members: 'get_active_members：查当前会话最近活跃成员（QQ 号、名字），用于 @ 或拍一拍。',
  read_forward: 'read_forward：展开合并转发；文本是 [合并转发聊天记录] 时用 messageId 调它。',
  send_forward: 'send_forward：把多条内容发成合并转发（目标须在白名单）。',
  memory_append: 'memory_append：记对某人的长期印象（尽量填 userId；≤40 字）。',
  memory_query: 'memory_query：查全局印象；传 userId 只看某人。',
  memory_remove: 'memory_remove：删过时印象（按 userId/target + content）。',
  memory_search: 'memory_search：按关键词搜跨会话旧聊天/记忆。',
  memory_archive: 'memory_archive：按天/小时翻聊天存档。',
  memory_favor: 'memory_favor：查看/微调对某人好感度（0~100，单次 ±10，别乱刷）。',
  memory_meme_save: 'memory_meme_save：存一条梗（原文 ≤60 字，可带 tags/note）。',
  memory_meme_search: 'memory_meme_search：按情绪/关键词搜梗库；强相关时可「脑内闪过」。',
  memory_todo_save: 'memory_todo_save：记待办（约好要办的事）。',
  memory_todo_done: 'memory_todo_done：待办办完了就勾掉。',
  report_feedback: 'report_feedback：给管理员报一条反馈/异常（不会发到群里）。'
};

/**
 * 重写 roleText 的工具区。
 * @param {string} roleText 现有角色卡
 * @param {string[]|null} enabledTools 白名单；null/[] = 全开
 * @returns {string} 新的 roleText
 */
export function syncRoleToolsSection(roleText, enabledTools) {
  const text = String(roleText ?? '');
  const all = !Array.isArray(enabledTools) || !enabledTools.length;
  const set = all ? null : new Set(enabledTools.map(String));

  // 只写角色卡认识的工具；send_message/finish 几乎永远在，仍按白名单过滤
  const lines = [];
  for (const [name, guide] of Object.entries(TOOL_ROLE_GUIDES)) {
    if (set && !set.has(name)) continue;
    lines.push(`- ${guide}`);
  }
  const listBody = lines.join('\n') || '- （当前白名单未开任何角色卡已知工具；正文永远不会自动发到 QQ，有 send_message 才要说话）';

  // 已有标记区 → 整段替换
  const re = new RegExp(
    `${escapeRe(ROLE_TOOLS_START)}[\\s\\S]*?${escapeRe(ROLE_TOOLS_END)}`,
    'm'
  );
  if (re.test(text)) {
    return text.replace(re, `${ROLE_TOOLS_START}\n${listBody}\n${ROLE_TOOLS_END}`);
  }

  // 无标记：若正文里已有「## 可用工具」标题，替换标题到文末（粗暴但直观）
  const heading = /^##\s*可用工具[^\n]*\n[\s\S]*$/m;
  if (heading.test(text)) {
    return text.replace(heading, buildSection(lines));
  }

  // 追加到文末
  const t = text.replace(/\s+$/, '');
  return `${t}\n\n${buildSection(lines)}\n`;
}

function buildSection(lines) {
  return [
    '## 可用工具（由工具白名单自动生成，改白名单会同步这里）',
    ROLE_TOOLS_START,
    lines.join('\n') || '- （当前白名单未开任何角色卡已知工具）',
    ROLE_TOOLS_END
  ].join('\n');
}

function escapeRe(s) {
  return String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * 保存配置时若改了 api.tools，顺手同步 persona.roleText。
 * @param {object} patch 即将写入的 config patch
 * @param {object} [opts] { currentRoleText } 可选：patch 里已带的新角色卡，以它为底改
 * @returns {{ roleText?: string, changed: boolean }}
 */
export function syncRoleToolsFromConfig(patch, opts = {}) {
  if (!patch || typeof patch !== 'object') return { changed: false };
  const apiPatch = patch.api;
  const hasToolsPatch = apiPatch
    && Object.prototype.hasOwnProperty.call(apiPatch, 'tools');
  if (!hasToolsPatch) return { changed: false };

  const base = String(
    opts.currentRoleText
    ?? patch.persona?.roleText
    ?? getConfig().persona?.roleText
    ?? ''
  );
  const nextTools = apiPatch.tools;
  const nextRole = syncRoleToolsSection(base, nextTools);
  if (nextRole === base) return { changed: false };
  return { roleText: nextRole, changed: true };
}
