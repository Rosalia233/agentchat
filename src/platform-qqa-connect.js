// Desktop import uses the local service directly; browser network permissions do not carry file import.
export async function connectQqaProfile({dir,token,binding,cloudBase,localBase='http://127.0.0.1:3322',fetcher=fetch}) {
  if(typeof dir!=='string'||!dir.trim())throw Error('请选择 QQ Agent 数据目录');
  if(!binding?.token||!binding?.ownerId)throw Error('尚未连接本机 Bot，请先打开本机 Bot 服务并重新打开客户端');
  if(typeof token!=='string'||!token)throw Error('请先登录当前服务器的主人账号');
  const local=new URL(localBase);
  if(!['http:','https:'].includes(local.protocol)||!['127.0.0.1','localhost','[::1]'].includes(local.hostname)||local.username||local.password)throw Error('接入只能由本机服务处理');
  const cloud=new URL(cloudBase),origin=cloud.origin;
  const who=await fetcher(new URL('/api/me',cloud),{headers:{authorization:'Bearer '+token},redirect:'error',signal:AbortSignal.timeout(15000)});
  if(!who.ok)throw Error('登录状态已失效，请重新登录后再接入');
  const me=await who.json();
  if(String(me.user?.id||'')!==String(binding.ownerId))throw Error('当前账号与本机 Bot 主人不一致，请切换到正确账号');
  const status=await fetcher(new URL('/api/local-bot-status',local),{redirect:'error',signal:AbortSignal.timeout(5000)});
  if(!status.ok)throw Error('本机 Bot 服务不可用，请检查连接状态');
  const ready=await status.json();
  if(ready.service!=='AgentChat-LocalBots'||!ready.webBridge||String(ready.ownerId)!==String(binding.ownerId))throw Error('本机服务与当前 Bot 连接不匹配，未导入任何数据');
  const response=await fetcher(new URL('/api/apibots/import-qqa',local),{method:'POST',headers:{authorization:'Bearer '+binding.token,origin,'content-type':'application/json'},body:JSON.stringify({dir:dir.trim()}),redirect:'error',signal:AbortSignal.timeout(120000)});
  let data;try{data=await response.json();}catch{throw Error('本机服务响应异常，请检查 Bot 列表后再试');}
  if(!response.ok)throw Error(response.status===401?'本机连接授权已失效，请重新连接本机 Bot':data.error||'QQ Agent 接入失败');
  if(!data.bot?.id)throw Error('接入结果缺少 Bot 信息，请刷新 Bot 列表确认');
  return data;
}
