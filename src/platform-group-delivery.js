import {groupResponseDecision} from './platform-bot-group-policy.js';
import {
  isOwnerPrivateGroup,
  extractBotAliases,
  createPrivateGroupCoordinator,
  formatQuotePrefix,
  describeNonTextAttachments,
} from './platform-private-group-coordinator.js';
import {
  parseGroupDpoCommand,
  resolveGroupDpoTarget,
  buildGroupDpoSampleContext,
} from './platform-dpo-feedback.js';
// API Bots do not need a connected agent WebSocket. Queue by Bot to preserve
// per-group history and avoid simultaneous private/group turns overwriting it.
export function createApiGroupDelivery({ apiBots, accounts, paceAllows, buildImageDataByUrl = null, readGroupHistory = null, publish, appendHistory, guard = null, debug = false, onError = console.warn }) {
  const queues = new Map(), pending = new Map();
  const privateCoordinator = createPrivateGroupCoordinator();
  const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
  function enqueue(id, task) {
    if ((pending.get(id) || 0) >= 64) { onError('[group] API Bot queue full:', id); return; }
    pending.set(id, (pending.get(id) || 0) + 1);
    const promise = (queues.get(id) || Promise.resolve()).then(async () => {
      const deadline = Date.now() + 120000;
      while (apiBots.busy.has(id)) {
        if (Date.now() >= deadline) throw new Error('Bot remained busy; group turn expired');
        await sleep(100);
      }
      await task();
    }).catch(error => onError('[group] API Bot 回复失败:', id, error?.message || error)).finally(() => {
      pending.set(id, pending.get(id) - 1);
      if (queues.get(id) === promise) { queues.delete(id); pending.delete(id); }
    });
    queues.set(id, promise);
  }
  const permitted = (groupId, id, ownerId) => {
    const group = accounts.groups[groupId];
    return group?.agentIds?.includes(id) && group.members.includes(ownerId)
      && (group.muteAll!==true || group.ownerId===ownerId || (group.admins||[]).includes(ownerId))
      && apiBots.bots.get(id)?.ownerId === ownerId && accounts.agentCanSpeakIn(id, groupId);
  };
  function deliver(message, group, { online = new Set(), skipAgentId = '', channel } = {}) {
    if (message?.fromAgent !== true && typeof message?.text === 'string' && apiBots.dpo) {
      const dpoCmd = parseGroupDpoCommand(message.text);
      if (dpoCmd) {
        const senderUid = String(message.userId || '');
        const ownedBots = [];
        for (const id of new Set(group?.agentIds || [])) {
          const b = apiBots.bots.get(id);
          if (!b || String(b.ownerId || '') !== senderUid) continue;
          const cleanName = String(accounts.agentName(id) || b.name || id).trim();
          ownedBots.push({
            id,
            name: cleanName,
            aliases: extractBotAliases({ ...b, name: cleanName }, apiBots.sisterPromptsFor?.(id)?.everydayPrompt || ''),
          });
        }
        if (ownedBots.length > 0) {
          for (const ob of ownedBots) online.add(ob.id);
          try {
            const rawHist = typeof readGroupHistory === 'function'
              ? readGroupHistory(message.groupId, channel?.id || message.channelId || '', senderUid)
              : [];
            const hist = (Array.isArray(rawHist) ? rawHist : [])
              .filter((m) => !(m.id && message.id && String(m.id) === String(message.id)));
            const resolved = resolveGroupDpoTarget({ ...dpoCmd, quote: message.quote || null }, hist, ownedBots);
            if (resolved.ok) {
              const { userText, history } = buildGroupDpoSampleContext(hist, resolved.targetIndex, resolved.botId);
              const scope = isOwnerPrivateGroup(group, apiBots) ? 'private-group' : 'public-group';
              const mode = typeof apiBots.resolveDpoMode === 'function'
                ? apiBots.resolveDpoMode(senderUid, resolved.botId, { userText, assistantText: resolved.targetMessage.text, history })
                : 'everyday';
              const chId = channel?.id || message.channelId || '';
              apiBots.dpo.recordFeedback(resolved.botId, resolved.botName, {
                rating: dpoCmd.rating,
                reason: resolved.reason,
                preferredText: resolved.preferredText,
                userText,
                assistantText: resolved.targetMessage.text,
                history,
                mode,
                scope,
                groupId: String(message.groupId || ''),
                groupName: String(group?.name || ''),
                channelId: String(chId),
                messageId: String(resolved.targetMessage.id || ''),
                sessionId: `group:${message.groupId}${chId ? `:${chId}` : ''}`,
              });
            }
          } catch (error) {
            onError('[dpo-group] 本地群聊标注失败:', error?.message || error);
          }
          return true;
        }
      }
    }
    if (isOwnerPrivateGroup(group, apiBots)) {
      if (message.fromAgent === true) return false;
      const members = Array.isArray(group.members) ? [...new Set(group.members.map(String).filter(Boolean))] : [];
      const ownerId = members[0] || '';
      const eligible = [];
      for (const id of new Set(group.agentIds || [])) {
        if (id === skipAgentId || online.has(id) || !apiBots.bots.has(id)) continue;
        const botOwnerId = accounts.agentOwnerOf(group, id) || ownerId;
        if (!permitted(message.groupId, id, botOwnerId) || accounts.isMuted(message.groupId, id)) continue;
        eligible.push({ id, bot: apiBots.bots.get(id), ownerId: botOwnerId });
      }
      if (!eligible.length) return false;
      for (const e of eligible) online.add(e.id);
      const candidates = eligible.map(({ id, bot }) => ({
        id,
        name: String(accounts.agentName(id) || bot.name || '').trim() || id,
      }));
      const aliasMap = new Map(eligible.map(({ id, bot }) => [
        id,
        extractBotAliases(
          { ...bot, name: String(accounts.agentName(id) || bot.name || '').trim() },
          apiBots.sisterPromptsFor?.(id)?.everydayPrompt || '',
        ),
      ]));
      const rawPrivateText = String(message.text || '');
      const rawAttachments = Array.isArray(message.attachments)
        ? message.attachments
        : (message.attachment ? [message.attachment] : []);
      const groupAttachments = rawAttachments
        .filter((a) => a && a.url && (!a.kind || a.kind === 'image' || a.kind === 'sticker'))
        .slice(0, 4);
      const groupKey = `${message.groupId}|${channel?.id || message.channelId || ''}`;
      return privateCoordinator.handleHumanMessage({
        groupKey,
        message: {
          ...message,
          attachments: groupAttachments,
          quotePrefix: formatQuotePrefix(message.quote),
          attachmentTag: describeNonTextAttachments(rawAttachments),
        },
        ownerId,
        candidates,
        aliasMap,
        readInitialHistory: () => (typeof readGroupHistory === 'function'
          ? readGroupHistory(message.groupId, channel?.id || message.channelId || '', ownerId)
          : []),
        invokeBot: async (step, ctx) => {
          const entry = eligible.find((x) => x.id === step.id);
          if (!entry) return null;
          const deadline = Date.now() + 45000;
          while (apiBots.busy.has(step.id)) {
            if (Date.now() >= deadline) return null;
            await sleep(120);
          }
          if (apiBots.groupInferencePaused() || !permitted(message.groupId, step.id, entry.ownerId) || accounts.isMuted(message.groupId, step.id)) {
            return null;
          }
          const effectiveAttachments = !step.isFollowUp && Array.isArray(ctx.turnAttachments)
            ? ctx.turnAttachments.filter((a) => a && a.url && (!a.kind || a.kind === 'image' || a.kind === 'sticker')).slice(0, 4)
            : [];
          const canSee = effectiveAttachments.length > 0 ? ((await apiBots.botSupportsVision?.(step.id)) ?? true) : false;
          const imageDataByUrl = canSee && effectiveAttachments.length > 0 && typeof buildImageDataByUrl === 'function'
            ? buildImageDataByUrl(effectiveAttachments)
            : undefined;
          if (ctx.currentSenderIsOwner && !rawPrivateText.trim() && groupAttachments.length > 0 && (!canSee || !imageDataByUrl?.size)) {
            return { silent: true, text: '' };
          }
          const content = `【群聊】${group.name}\n说话人：${ctx.currentSenderName}\n内容：${ctx.currentPromptText}`;
          return apiBots.chat(entry.ownerId, step.id, '', content, {
            groupId: message.groupId,
            ownerName: message.senderName || accounts.users?.[ownerId]?.name || '',
            ownerPrivateGroup: true,
            allowSilent: step.allowSilent === true,
            groupTurnHint: ctx.groupTurnHint || '',
            groupHistory: ctx.groupHistory,
            groupBotNames: candidates.map((c) => c.name),
            attachments: canSee ? effectiveAttachments : [],
            imageDataByUrl,
            messageId: step.isFollowUp ? `gf_${Date.now()}_${step.id}` : (message.id || `g_${message.groupId}_${message.at || ''}`),
            senderId: ctx.currentSenderIsOwner ? (message.userId || '') : step.triggerSenderName,
            senderName: ctx.currentSenderName,
            moodText: ctx.currentPromptText,
            addressed: !step.allowSilent,
            senderIsOwner: ctx.currentSenderIsOwner,
            fromBot: ctx.fromBot === true,
            rootOwnerText: ctx.rootOwnerText || '',
            scopedOwnerText: ctx.scopedOwnerText,
            isDirectlyTouchedNow: ctx.isDirectlyTouchedNow,
            signal: ctx.signal,
            canCommit: ctx.canCommit,
          });
        },
        onBotReply: async (step, result) => {
          const entry = eligible.find((x) => x.id === step.id);
          if (!entry || !permitted(message.groupId, step.id, entry.ownerId) || accounts.isMuted(message.groupId, step.id)) {
            return null;
          }
          const name = candidates.find((c) => c.id === step.id)?.name || entry.bot.name;
          const text = String(result?.text || '').trim();
          if (!text) return null;
          const innerThought = typeof result?.innerThought === 'string' ? result.innerThought.trim().slice(0, 220) : '';
          const currentGroup = accounts.groups[message.groupId];
          const replyChannel = accounts.groupChannel(currentGroup, message.channelId);
          const event = {
            id: result?.msgId || `m_${globalThis.crypto.randomUUID().replaceAll('-', '').slice(0, 12)}`,
            kind: 'group',
            groupId: message.groupId,
            userId: entry.ownerId,
            peerId: message.groupId,
            agentId: step.id,
            channelId: replyChannel?.id || '',
            channelName: replyChannel?.name || '',
            senderName: name,
            senderAvatar: accounts.agentAvatar(step.id),
            text,
            ...(innerThought ? { innerThought } : {}),
            at: Date.now(),
            fromAgent: true,
          };
          if (typeof guard === 'function') {
            const verdict = guard(event);
            if (!verdict?.ok) return null;
            event.text = verdict.text;
          }
          appendHistory(event);
          publish(event);
          for (const other of candidates) {
            if (other.id === step.id) continue;
            try {
              apiBots.recordGroupMessage(entry.ownerId, other.id, message.groupId, `【群聊】${group.name}\n说话人：${name}\n内容：${event.text}`, { at: event.at, msgId: event.id });
            } catch { /* ignore sync error */ }
          }
          return { id: event.id, at: event.at, text: event.text, senderName: name, mode: result.mode || 'everyday' };
        },
        onError,
      });
    }
    if (message.fromAgent === true) return false;
    let delivered = false;
    const mentions = Array.isArray(message.mentions) ? message.mentions.map(String) : [];
    for (const id of new Set(group.agentIds || [])) {
      try {
        if (id === skipAgentId || online.has(id) || !apiBots.bots.has(id)) continue;
        const bot = apiBots.bots.get(id), ownerId = accounts.agentOwnerOf(group, id);
        if (!permitted(message.groupId, id, ownerId) || accounts.isMuted(message.groupId, id)) continue;
        const name = String(accounts.agentName(id) || bot.name || '').trim();
        const decision = groupResponseDecision({...bot,id,name},message);
        const mentioned = decision.addressed;
        const category = channel ? (group.categories || []).find(c => c.id === channel.categoryId) : null;
        const settings = { ...bot, id };
        // Quiet observation does not consume response quota or invoke the model.
        const speak = decision.reply && paceAllows(settings, message.groupId, { mentioned, categoryId: category?.id || '' });
        if (debug) console.log('[group-api-bot]', JSON.stringify({ id, groupId: message.groupId, mentioned, speak }));
        online.add(id); delivered = true;
        enqueue(id, async () => {
          if (!permitted(message.groupId, id, ownerId) || accounts.isMuted(message.groupId, id)) return;
          const isOwnerSender = message.fromAgent !== true && String(message.userId || '') === String(ownerId || '');
          const rolePrefix = isOwnerSender ? '主人' : '群友';
          const senderLabel = `${rolePrefix}·${String(message.senderName || (isOwnerSender ? '主人' : message.userId || '群成员')).trim()}`;
          const rawText = String(message.text || '');
          const cleanRaw = rawText.trim();
          const quotePrefix = formatQuotePrefix(message.quote);
          const rawPublicAttachments = Array.isArray(message.attachments)
            ? message.attachments
            : (message.attachment ? [message.attachment] : []);
          const attachTag = describeNonTextAttachments(rawPublicAttachments);
          const groupAttachments = rawPublicAttachments
            .filter(a => a && a.url && (!a.kind || a.kind === 'image' || a.kind === 'sticker')).slice(0, 4);
          const canSee = (await apiBots.botSupportsVision?.(id)) ?? true;
          const imageDataByUrl = canSee && groupAttachments.length && typeof buildImageDataByUrl === 'function'
            ? buildImageDataByUrl(groupAttachments)
            : undefined;
          const bodyText = [quotePrefix, rawText, (!cleanRaw ? attachTag : '')].filter(Boolean).join(' ').trim();
          const content = `【群聊】${group.name}\n说话人：${senderLabel}\n内容：${bodyText || '[消息]'}`;
          if (!speak || (!cleanRaw && (!canSee || !imageDataByUrl?.size))) {
            apiBots.recordGroupMessage(ownerId, id, message.groupId, content);
            return;
          }
          const result = await apiBots.chat(ownerId, id, '', content, { groupId: message.groupId, groupBotNames: (group.agentIds || []).map(id => accounts.agentName(id)).filter(Boolean),
            ownerName: isOwnerSender ? (message.senderName || accounts.users?.[ownerId]?.name || '') : '',
            attachments: canSee ? groupAttachments : [], imageDataByUrl,
            // MOOD-MIGRATION：群聊心跳消息无真实 id 时用 group+at 生成稳定幂等键，重投不重复记账。
            messageId: message.id || `g_${message.groupId}_${message.at || ''}`,
            senderId: message.userId || '', senderName: message.senderName || '',
            moodText: cleanRaw || attachTag,
            addressed: mentioned,
            senderIsOwner: isOwnerSender });
          if (!permitted(message.groupId, id, ownerId) || accounts.isMuted(message.groupId, id)) return;
          const text = String(result?.text || '').trim();
          if (!text) return;
          const innerThought = typeof result?.innerThought === 'string' ? result.innerThought.trim().slice(0, 220) : '';
          const currentGroup = accounts.groups[message.groupId];
          const replyChannel = accounts.groupChannel(currentGroup, message.channelId);
          const event = { id: result?.msgId || `m_${globalThis.crypto.randomUUID().replaceAll('-', '').slice(0,12)}`, kind: 'group',
            groupId: message.groupId, userId: ownerId, peerId: message.groupId, agentId: id,
            channelId: replyChannel?.id || '', channelName: replyChannel?.name || '', senderName: name,
            senderAvatar: accounts.agentAvatar(id), text, ...(innerThought ? { innerThought } : {}), at: Date.now(), fromAgent: true,
            replyToOwner: isOwnerSender, ownerTitle: apiBots.ownerExclusiveTitleFor?.(id) || '' };
          // #9（12-07）：群聊护栏（限流 / 刷屏 / 攻击 / 套隐私 / @全体 / 密钥打码），被拦就不入库不广播
          if (typeof guard === 'function') {
            const verdict = guard(event);
            if (!verdict?.ok) return;
            event.text = verdict.text;
          }
          appendHistory(event);
          publish(event);
        });
      } catch (error) { onError('[group] API Bot 处理异常:', id, error?.message || error); }
    }
    return delivered;
  }
  return {
    deliver,
    handleRevokeMessage: (groupId, channelId, messageId) => privateCoordinator.handleRevokeMessage(`${groupId}|${channelId || ''}`, messageId),
    drain: () => Promise.all([...queues.values()]),
    pending: () => [...pending.values()].reduce((s, n) => s + n, 0),
  };
}
