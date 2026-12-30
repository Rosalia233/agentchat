import { randomUUID } from 'node:crypto';
import { redactSecrets } from '../platform-collab-security.js';

// Never make local-only results part of a mixed-provider or shared workflow.
export function privateExtensions({ room, member, apiBots, signal, local, permissionMode, restricted }) {
  function allowed() {
    if (!local || restricted || permissionMode !== 'full' || member.kind !== 'apibot' ||
        !member.allowLocalMcp || room.groupId || room.collaborators?.length || room.comfyStudioEnabled) return false;
    const members = room.members || [];
    return members.some(m => m.id === member.id && m.allowLocalMcp === true && m.enableTools !== false) &&
      members.every(m => m.kind === 'apibot' && m.botId === member.botId);
  }
  if (!allowed()) return null;
  const session = apiBots?.collabLocalSession?.(room.ownerId, member.botId, signal);
  if (!session) return null;
  const definitions = session.definitions.slice(0, 12);
  const names = new Set(definitions.map(d => d.function.name));
  let calls = 0;
  return {
    definitions, names,
    async execute(name, args) {
      signal?.throwIfAborted();
      if (!allowed() || !names.has(name) || !session.authorized(name)) return '错误：本机扩展授权已失效。';
      if (calls >= 8) return '错误：本轮本机扩展调用次数已满。';
      calls++;
      const result = await session.dispatch({ id: randomUUID(), function: { name, arguments: args } }, 0);
      return result.ok ? redactSecrets(JSON.stringify(result.output).slice(0,8192)) : '错误：本机扩展未完成 ' + result.code;
    },
  };
}
