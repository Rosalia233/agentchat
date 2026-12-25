let botChatRevision = 0;
async function refreshBotChat() {
  if (!state.token) return;
  const revision = ++botChatRevision;
  try {
    const [pending, mine] = await Promise.all([api('/api/botchat/pending'), api('/api/botchat/mine')]);
    if (revision !== botChatRevision) return;
    state.guestAgents = (mine.items || []).filter(item => item.status === 'approved').map(item => ({id:item.agentId,name:item.agentName,avatar:item.avatar,online:item.online,guest:true}));
    renderConversations();
    let box = $('botchat-requests');
    if (!box) {
      box = document.createElement('section'); box.id = 'botchat-requests'; box.className = 'setting-group';
      $('agent-list').after(box);
    }
    box.replaceChildren();
    const heading = document.createElement('h4'); heading.textContent = 'Bot 聊天申请'; box.append(heading);
    if (!(pending.items || []).length) {const p=document.createElement('p');p.className='muted';p.textContent='没有待处理的申请。';box.append(p);}
    for (const item of pending.items || []) {
      const row=document.createElement('div');row.className='agent-manage-row';
      const text=document.createElement('span');text.textContent=`${item.requesterName} 想和 ${item.agentName} 聊天`;row.append(text);
      for (const [action,label] of [['approve','同意'],['reject','拒绝']]) {
        const button=document.createElement('button');button.textContent=label;
        button.onclick=async()=>{button.disabled=true;try{await api('/api/botchat/review',{method:'POST',body:JSON.stringify({agentId:item.agentId,requesterId:item.requesterId,action})});await refreshBotChat();}catch(error){show('status',error.message);button.disabled=false;}};
        row.append(button);
      }
      box.append(row);
    }
  } catch(error) {show('status','读取 Bot 聊天申请失败：'+error.message);}
}
document.addEventListener('click', event => {if(event.target.closest('#open-settings, #open-settings-secondary'))refreshBotChat();});
// init() may already be waiting for the account request when this script loads.
if (state.token) refreshBotChat();
