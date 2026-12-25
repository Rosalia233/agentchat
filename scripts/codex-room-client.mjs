import {parseArgs} from 'node:util';

const usage = `node scripts/codex-room-client.mjs status [--run RUN_ID]
node scripts/codex-room-client.mjs dispatch --target MEMBER_ID --request REQUEST_ID --instruction "任务内容"
环境变量 CODEX_ROOM_URL（服务根地址）、CODEX_ROOM_ID、CODEX_ROOM_TOKEN（仅房间授权）。
只读授权只能查状态。派工需单独授权，重试沿用相同的请求 ID。`;

async function main() {
  const {values, positionals} = parseArgs({allowPositionals:true, options:{
    help:{type:'boolean'}, run:{type:'string'}, target:{type:'string'},
    request:{type:'string'}, instruction:{type:'string'}
  }});
  if (values.help) return console.log(usage);
  const [action] = positionals;
  const dispatch = action === 'dispatch';
  const {CODEX_ROOM_URL:base, CODEX_ROOM_ID:room, CODEX_ROOM_TOKEN:token} = process.env;
  const url = new URL(base);
  const local = ['127.0.0.1','[::1]','localhost'].includes(url.hostname);
  if ((url.protocol !== 'https:' && !(local && url.protocol === 'http:')) ||
      url.username || url.password || url.pathname !== '/' || url.search || url.hash ||
      !/^[\w-]+$/.test(room || '') || !token?.startsWith('cxg_') ||
      positionals.length !== 1 || (dispatch
        ? ('run' in values || !values.target || !values.request || !values.instruction?.trim())
        : (action !== 'status' || Object.keys(values).some(k => k !== 'run') || values.run === ''))) {
    throw new Error();
  }
  url.pathname = '/api/collab/external/' + room + '/' + action;
  const res = await fetch(url, {
    method:dispatch ? 'POST' : 'GET', redirect:'error', signal:AbortSignal.timeout(15000),
    headers:{Authorization:'Bearer ' + token, 'Content-Type':'application/json'},
    body:dispatch ? JSON.stringify({targetAgentId:values.target, requestId:values.request,
      instruction:values.instruction}) : undefined
  });
  if (!res.ok) {
    console.error('HTTP ' + res.status);
    process.exitCode = 1;
    return;
  }
  const data = await res.json();
  const result = values.run ? data.runs.find(r => r.runId === values.run) : data;
  if (!result) {
    console.error('当前授权下找不到该运行记录');
    process.exitCode = 1;
    return;
  }
  console.log(JSON.stringify(result).replaceAll(token, '[redacted]'));
}

main().catch(() => {
  console.error('请检查参数、环境变量和服务连接。\n' + usage);
  process.exitCode = 1;
});
