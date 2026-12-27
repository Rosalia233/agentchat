// Presentation helpers only. Never issue a task, change a permission or start an engine.
(function(){
  'use strict';
  const key=id=>'agentchat.ux.1.'+encodeURIComponent(typeof state!=='undefined' && state.myId || 'guest')+'.'+id;
  function read(id,fallback=''){
    try{return localStorage.getItem(key(id))??fallback;}catch{return fallback;}
  }
  function write(id,value){
    try{localStorage.setItem(key(id),String(value));}catch{}
  }
  function restore(root) {
    for(const el of root?.querySelectorAll('details[data-ux-pref]')||[]){
      const value=read(el.dataset.uxPref);
      if(value)el.open=value==='open';
    }
  }
  document.addEventListener('toggle',e=>{
    const n=e.target;
    if(n.isConnected && n.matches?.('details[data-ux-pref]'))write(n.dataset.uxPref,n.open?'open':'closed');
  },true);
  function view(id,kb=false){
    if(!['memory','apibots','recent'].includes(id))return;
    const tab=document.querySelector('.list-tab[data-view="'+id+'"]');
    if(tab)tab.click();
    else if(typeof state!=='undefined'){state.view=id;syncWorkspace();}
    if(kb){
      const btn=document.querySelector('[data-mh="kb"]');
      if(btn?.getAttribute('aria-pressed')!=='true')btn?.click();
    }
  }
  document.addEventListener('click',e=>{
    const el=e.target.closest?.('[data-ux-view]');
    if(el)view(el.dataset.uxView,el.hasAttribute('data-ux-kb'));
  });
  function explain(error,area='chat'){
    const msg=String(error?.message||error||'').trim();
    const retry={memory:'打开「更多」点「刷新」。',collab:'在协作室点「更多」，检查本机连接后重试。',comfy:'打开「工具 → 设置」检查地址，再点「刷新」。',compute:'打开桌面端后，点算力页的「刷新」。',characters:'在「角色设定与本机模型」检查模型地址，确认电脑上的模型已启动。'}[area]||'检查网络后，再打开这段对话。';
    if(/quota|额度.*(用尽|不足)|insufficient balance/i.test(msg))return '当前模型的可用额度不足。请检查该模型的额度，或换一个模型。';
    if(/\b401\b|登录已过期|未登录|unauthori[sz]ed|invalid api key/i.test(msg))return /api key|模型密钥/i.test(msg)?'模型密钥无效。打开 AI 的助手设置，更新密钥后再试。':'登录已过期。请重新登录，再回到这里。';
    if(/\b403\b|forbidden|access denied/i.test(msg))return '当前账号没有权限。请切换到有权限的账号，或请房主确认授权。';
    if(/\b429\b|rate.limit|请求过于频繁/i.test(msg))return '服务暂时限制了请求次数。稍等片刻再试，或切换模型。';
    if(/out of memory|显存不足|cuda.*memory/i.test(msg))return '显存不够。先在算力页停止不用的模型，再降低图片尺寸或改用小模型。';
    if(/context_length_exceeded|maximum context length/i.test(msg))return '这段对话太长了。保留关键内容，开一个新对话再试。';
    if(/EADDRINUSE|address already in use|端口.*占用/i.test(msg))return '这个端口已有服务在用。先看它是否已经启动，或在设置里换一个空闲端口。';
    if(/ENOSPC|no space left|磁盘空间不足/i.test(msg))return '磁盘空间不够。到算力页的「磁盘」查看剩余空间，清理后再试。';
    if(/model not found|模型不存在|未找到模型/i.test(msg))return '没找到选中的模型。在算力页的「磁盘」重新扫描，或在模型库下载一个。';
    if(/timeout|timed out|超时|AbortError/i.test(msg))return '等待时间过长。请先检查任务是否仍在运行，避免重复提交。'+retry;
    if(/failed to fetch|fetch failed|NetworkError|网络错误|ECONN|ENOTFOUND|bad gateway|\b50[234]\b|load failed|请连接本机|本机角色操作失败/i.test(msg))return '暂时连不上服务。'+retry;
    if(/模型未返回文本|模型暂不可用/.test(msg))return '模型没有回复。'+retry;
    if(!msg || /^(?:error|undefined|null|HTTP \d{3}|internal server error|unexpected token|TypeError|SyntaxError)/i.test(msg))return '当前操作没有完成。'+retry;
    return msg;
  }
  window.AgentChatUX={read,write,restore,view,explain};
})();
